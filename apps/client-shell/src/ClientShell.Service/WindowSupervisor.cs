using System.ComponentModel;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using ClientShell.Ipc;
using Microsoft.Extensions.Logging;

namespace ClientShell.Service;

/// <summary>A Windows session somebody is signed in to.</summary>
/// <param name="Id">The session number.</param>
/// <param name="User">The account signed in.</param>
/// <param name="Administrator">Whether its processes run with administrator rights.</param>
/// <param name="LimitedAdministrator">An administrator whose processes are limited by UAC.</param>
internal sealed record GuestSession(
    int Id,
    SecurityIdentifier User,
    bool Administrator,
    bool LimitedAdministrator = false);

/// <param name="Program">Full path.</param>
/// <param name="Variables">Added to the environment of the account. Holds the nonce.</param>
/// <param name="Arguments">None for the window.</param>
internal sealed record LaunchSpec(
    string Program,
    IReadOnlyDictionary<string, string> Variables,
    string Arguments = "")
{
    public override string ToString() => Program;
}

/// <summary>A process the service started. While it is not disposed, Windows gives its id to no other.</summary>
internal interface IWindowProcess : IDisposable
{
    int Id { get; }

    bool HasExited { get; }

    void Kill();
}

/// <summary>What the supervisor needs from Windows.</summary>
internal interface ISessionSystem
{
    IReadOnlyList<GuestSession> Sessions();

    /// <summary>Starts a program in that session, with the rights of its user.</summary>
    /// <exception cref="InvalidOperationException">The session no longer belongs to that account.</exception>
    IWindowProcess Start(int sessionId, SecurityIdentifier account, LaunchSpec spec);
}

/// <summary>
/// Keeps one window running in each session of the guest account, and nowhere else. Each start gets a
/// new nonce, and the pipe answers only the process that was started and that sends it. Thread safe.
/// </summary>
internal sealed partial class WindowSupervisor(
    ISessionSystem system,
    SecurityIdentifier account,
    string program,
    Func<PipeStream, int?> callerProcessId,
    TimeProvider time,
    ILogger logger) : IPipeCallerCheck
{
    /// <summary>
    /// The least time between two starts in one session, so that a window that cannot run is not
    /// started in a tight loop. With a tick every second it comes back within 5 s.
    /// </summary>
    public static readonly TimeSpan MinimumInterval = TimeSpan.FromSeconds(3);

    private readonly Dictionary<int, Launch> _launches = [];
    private readonly Dictionary<int, long> _lastStart = [];
    private readonly Throttle _warnings = new(time, TimeSpan.FromMinutes(1));
    private readonly Lock _gate = new();
    private bool _stopped;

    /// <summary>Drops windows that ended and starts the ones that are missing. Called every second.</summary>
    public void Tick()
    {
        // Held while starting, so that a new window cannot call before it is known.
        lock (_gate)
        {
            if (_stopped)
            {
                return;
            }
            foreach (var (id, launch) in _launches.Where(l => l.Value.Process.HasExited).ToList())
            {
                launch.Process.Dispose();
                _launches.Remove(id);
                if (Warn("ended"))
                {
                    LogEnded(logger, id);
                }
            }

            IReadOnlyList<GuestSession> sessions;
            try
            {
                sessions = system.Sessions();
            }
#pragma warning disable CA1031 // Windows is asked again at the next tick.
            catch (Exception error)
            {
                if (Warn("sessions"))
                {
                    LogSessionsFailed(logger, Describe(error));
                }
                return;
            }
#pragma warning restore CA1031

            foreach (var session in sessions)
            {
                // Session 0 holds services; nothing is ever shown there.
                if (session.Id != 0 && session.User.Equals(account) && !_launches.ContainsKey(session.Id))
                {
                    Start(session);
                }
            }
        }
    }

    /// <summary>Closes the windows and starts no more. A crash does not come here, so it unlocks nothing.</summary>
    public void Stop()
    {
        lock (_gate)
        {
            _stopped = true;
            foreach (var launch in _launches.Values)
            {
                try
                {
                    launch.Process.Kill();
                }
                catch (Win32Exception error)
                {
                    LogStopFailed(logger, Describe(error));
                }
                launch.Process.Dispose();
            }
            _launches.Clear();
        }
    }

    public PipeRefusal? CheckConnection(NamedPipeServerStream pipe)
    {
        var caller = callerProcessId(pipe);
        lock (_gate)
        {
            // While no window runs there is none to keep waiting: the caller is read, so that the log
            // says who it was, and Check refuses it.
            return Find(caller) is null && _launches.Values.Any(l => !l.Process.HasExited)
                ? PipeRefusal.NotTheWindow
                : null;
        }
    }

    public PipeRefusal? Check(NamedPipeServerStream pipe, string? nonce)
    {
        var caller = callerProcessId(pipe);
        lock (_gate)
        {
            var launch = Find(caller);
            if (launch is null)
            {
                return PipeRefusal.NotTheWindow;
            }
            return nonce is not null
                && CryptographicOperations.FixedTimeEquals(
                    Encoding.UTF8.GetBytes(nonce), Encoding.UTF8.GetBytes(launch.Nonce))
                    ? null
                    : PipeRefusal.BadNonce;
        }
    }

    private Launch? Find(int? processId) =>
        _launches.Values.FirstOrDefault(l => l.Process.Id == processId && !l.Process.HasExited);

    // The text of a warning never changes from one time to the next: the buffer sent to the server
    // then keeps one copy, and repeats cannot push older errors out of it. The count stays here.
    private bool Warn(string kind)
    {
        if (!_warnings.Allow(kind, out var held))
        {
            return false;
        }
        if (held > 0)
        {
            LogHeld(logger, held, kind);
        }
        return true;
    }

    private static string Describe(Exception error) => error is Win32Exception windows
        ? $"Windows error {windows.NativeErrorCode}"
        : error.GetType().Name;

    private void Start(GuestSession session)
    {
        // The window has the rights of its user. It is never run with those of an administrator.
        if (session.Administrator)
        {
            if (Warn("administrator"))
            {
                LogAdministrator(logger, session.Id);
            }
            return;
        }
        if (_lastStart.TryGetValue(session.Id, out var last) && time.GetElapsedTime(last) < MinimumInterval)
        {
            return;
        }
        _lastStart[session.Id] = time.GetTimestamp();

        var nonce = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        var variables = new Dictionary<string, string> { [ChildEnvironment.NonceVariable] = nonce };
        try
        {
            var process = system.Start(session.Id, account, new LaunchSpec(program, variables));
            _launches[session.Id] = new Launch(process, nonce);
            LogStarted(logger, session.Id);
            if (session.LimitedAdministrator && Warn("limited"))
            {
                LogLimitedAdministrator(logger);
            }
        }
#pragma warning disable CA1031 // Tried again after the interval.
        catch (Exception error)
        {
            if (Warn("start"))
            {
                LogStartFailed(logger, Describe(error));
            }
        }
#pragma warning restore CA1031
    }

    private sealed record Launch(IWindowProcess Process, string Nonce)
    {
        public override string ToString() => nameof(Launch);
    }

    [LoggerMessage(Level = LogLevel.Information, Message = "Started the window in session {Session}.")]
    private static partial void LogStarted(ILogger logger, int session);

    [LoggerMessage(
        Level = LogLevel.Warning,
        Message = "The window in session {Session} ended and is started again.")]
    private static partial void LogEnded(ILogger logger, int session);

    [LoggerMessage(
        Level = LogLevel.Warning,
        Message = "The window could not be started: {Failure}.")]
    private static partial void LogStartFailed(ILogger logger, string failure);

    [LoggerMessage(
        Level = LogLevel.Warning,
        Message = "The Windows sessions could not be read: {Failure}.")]
    private static partial void LogSessionsFailed(ILogger logger, string failure);

    [LoggerMessage(
        Level = LogLevel.Warning,
        Message = "No window in session {Session}: its account has administrator rights.")]
    private static partial void LogAdministrator(ILogger logger, int session);

    [LoggerMessage(
        Level = LogLevel.Warning,
        Message = "The window account is an administrator, limited by UAC. It should be a standard account.")]
    private static partial void LogLimitedAdministrator(ILogger logger);

    [LoggerMessage(Level = LogLevel.Information, Message = "{Held} more warnings of kind {Kind} were not logged.")]
    private static partial void LogHeld(ILogger logger, int held, string kind);

    [LoggerMessage(Level = LogLevel.Warning, Message = "The window could not be closed: {Failure}.")]
    private static partial void LogStopFailed(ILogger logger, string failure);
}
