// P2-18: the service starts and watches the window, and the pipe answers only that window.
// No test starts the window itself, needs LocalSystem or changes anything in Windows.
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Pipes;
using System.Security.Principal;
using ClientShell.Core;
using ClientShell.Ipc;
using ClientShell.Service;
using ClientShell.UI;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Club.WindowsShared;
using Xunit;

namespace ClientShell.Tests;

public class WindowTests
{
    private const string Program = @"C:\club\ClientShell.UI.exe";

    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;
    private static readonly SecurityIdentifier Guest = new("S-1-5-21-1111111111-2222222222-3333333333-1001");
    private static readonly SecurityIdentifier Other = new("S-1-5-21-1111111111-2222222222-3333333333-1002");

    private readonly Clock _clock = new();
    private readonly FakeSystem _system = new();
    private readonly ListLogger _log = new();
    private int? _caller;

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static string NewName() => "club-test-" + Guid.NewGuid().ToString("N");

    private WindowSupervisor Supervisor(Func<PipeStream, int?>? caller = null) =>
        new(_system, Guest, Program, caller ?? (_ => _caller), _clock, _log);

    private void Run(WindowSupervisor supervisor, int seconds)
    {
        for (var i = 0; i < seconds; i++)
        {
            _clock.Advance(TimeSpan.FromSeconds(1));
            supervisor.Tick();
        }
    }

    [Fact]
    public void The_window_is_started_in_the_session_of_the_guest_account_only()
    {
        _system.Signed =
        [
            new GuestSession(0, Guest, false),
            new GuestSession(1, Other, false),
            new GuestSession(2, Guest, false),
            new GuestSession(3, Guest, true),
        ];
        var supervisor = Supervisor();

        Run(supervisor, 10);

        var started = Assert.Single(_system.Started);
        Assert.Equal(2, started.Session);
        Assert.Equal(Guest, started.Account);
        Assert.Equal(Program, started.Spec.Program);
        Assert.Equal("", started.Spec.Arguments);
    }

    [Fact]
    public void An_administrator_guest_gets_no_window_and_one_warning()
    {
        _system.Signed = [new GuestSession(2, Guest, true)];

        Run(Supervisor(), 30);

        Assert.Empty(_system.Started);
        Assert.Single(_log.Lines, line => line.Contains("administrator rights", StringComparison.Ordinal));
    }

    [Fact]
    public void Nothing_is_started_until_the_guest_signs_in()
    {
        var supervisor = Supervisor();
        Run(supervisor, 5);
        Assert.Empty(_system.Started);

        _system.Signed = [new GuestSession(1, Guest, false)];
        Run(supervisor, 1);

        Assert.Single(_system.Started);
    }

    [Theory]
    [InlineData(0)] // Ended at once.
    [InlineData(1)]
    [InlineData(600)]
    public void A_window_that_ends_is_started_again_within_5_seconds(int ranSeconds)
    {
        _system.Signed = [new GuestSession(1, Guest, false)];
        var supervisor = Supervisor();
        supervisor.Tick();
        // A running window asks every second: a silent one counts as hung (P2-20).
        _caller = _system.Started[0].Process.Id;
        using var pipe = new NamedPipeServerStream(NewName());
        for (var second = 0; second < ranSeconds; second++)
        {
            Run(supervisor, 1);
            Assert.Null(supervisor.Check(pipe, _system.Started[0].Spec.Variables[ChildEnvironment.NonceVariable]));
        }

        var first = Assert.Single(_system.Started);
        first.Process.HasExited = true;
        Run(supervisor, 5);

        Assert.Equal(2, _system.Started.Count);
        Assert.True(first.Process.Disposed);
    }

    [Fact]
    public void A_window_that_keeps_ending_is_not_started_in_a_tight_loop_and_warnings_are_limited()
    {
        _system.Signed = [new GuestSession(1, Guest, false)];
        _system.EndAtOnce = true;
        var supervisor = Supervisor();

        for (var i = 0; i < 600; i++)
        {
            _clock.Advance(TimeSpan.FromMilliseconds(100));
            supervisor.Tick();
        }

        Assert.InRange(_system.Started.Count, 19, 21); // 60 s, one per 3 s.
        Assert.Single(_log.Lines, line => line.Contains("ended and is started again", StringComparison.Ordinal));
    }

    [Fact]
    public void Each_launch_has_a_new_long_nonce()
    {
        _system.Signed = [new GuestSession(1, Guest, false)];
        _system.EndAtOnce = true;

        Run(Supervisor(), 12);

        var nonces = _system.Started.Select(s => s.Spec.Variables[ChildEnvironment.NonceVariable]).ToList();
        Assert.True(nonces.Count > 2);
        Assert.Equal(nonces.Count, nonces.Distinct().Count());
        Assert.All(nonces, nonce => Assert.Equal(64, nonce.Length));
        Assert.All(nonces, nonce => Assert.DoesNotContain(_log.Lines, l => l.Contains(nonce, StringComparison.Ordinal)));
    }

    [Fact]
    public void A_failure_to_start_or_to_list_the_sessions_is_tried_again()
    {
        _system.Signed = [new GuestSession(1, Guest, false)];
        _system.StartFails = true;
        var supervisor = Supervisor();
        Run(supervisor, 30);
        Assert.Single(_log.Lines, line => line.Contains("could not be started", StringComparison.Ordinal));

        _system.StartFails = false;
        _system.ListFails = true;
        Run(supervisor, 30);
        Assert.Empty(_system.Started);
        Assert.Single(_log.Lines, line => line.Contains("sessions could not be read", StringComparison.Ordinal));

        _system.ListFails = false;
        Run(supervisor, 5);
        Assert.Single(_system.Started);
    }

    [Fact]
    public void A_stop_closes_the_window_and_starts_no_other()
    {
        _system.Signed = [new GuestSession(1, Guest, false)];
        var supervisor = Supervisor();
        supervisor.Tick();

        supervisor.Stop();
        Run(supervisor, 10);

        var process = Assert.Single(_system.Started).Process;
        Assert.True(process.Killed);
        Assert.True(process.Disposed);
    }

    public static TheoryData<string, PipeRefusal?> Callers => new()
    {
        { "the window", null },
        { "no nonce", PipeRefusal.BadNonce },
        { "a wrong nonce", PipeRefusal.BadNonce },
        { "a nonce cut short", PipeRefusal.BadNonce },
        { "the nonce of an ended window", PipeRefusal.BadNonce },
        { "another process", PipeRefusal.NotTheWindow },
        { "an unknown process", PipeRefusal.NotTheWindow },
        { "an ended window", PipeRefusal.NotTheWindow },
    };

    [Theory]
    [MemberData(nameof(Callers))]
    public void Only_the_started_window_with_its_nonce_passes(string who, PipeRefusal? expected)
    {
        _system.Signed = [new GuestSession(1, Guest, false)];
        var supervisor = Supervisor();
        supervisor.Tick();
        var first = _system.Started[0];
        var old = first.Spec.Variables[ChildEnvironment.NonceVariable];
        first.Process.HasExited = true;
        Run(supervisor, 5);
        var window = _system.Started[1];
        var nonce = window.Spec.Variables[ChildEnvironment.NonceVariable];
        _caller = window.Process.Id;

        switch (who)
        {
            case "no nonce": nonce = null; break;
            case "a wrong nonce": nonce = new string('A', 64); break;
            case "a nonce cut short": nonce = nonce[..63]; break;
            case "the nonce of an ended window": nonce = old; break;
            case "another process": _caller = window.Process.Id + 1; break;
            case "an unknown process": _caller = null; break;
            case "an ended window": window.Process.HasExited = true; break;
            default: break;
        }

        using var pipe = new NamedPipeServerStream(NewName());
        Assert.Equal(expected, supervisor.Check(pipe, nonce));
    }

    // Over a real pipe, with Windows itself naming the calling process: this one.
    [Theory]
    [InlineData(true, true, ServiceLinkState.Connected)]
    [InlineData(true, false, ServiceLinkState.Rejected)]
    [InlineData(false, true, ServiceLinkState.Rejected)]
    public async Task The_pipe_answers_the_window_and_nothing_else(bool isWindow, bool sendsNonce, ServiceLinkState expected)
    {
        _system.Signed = [new GuestSession(1, Guest, false)];
        _system.NextId = isWindow ? Environment.ProcessId : Environment.ProcessId + 1;
        var supervisor = Supervisor(WindowsNative.ClientProcessId);
        supervisor.Tick();
        var nonce = _system.Started[0].Spec.Variables[ChildEnvironment.NonceVariable];
        var refusals = new ConcurrentQueue<PipeRefusal>();
        var name = NewName();
        await using var server = new PipeServer(
            new PipeServerOptions
            {
                PipeName = name,
                ServiceAccount = Me,
                ClientAccount = Me,
                CallerCheck = supervisor,
            },
            refusals.Enqueue);
        server.Start();

        var client = new PipeClient(new PipeClientOptions
        {
            PipeName = name,
            ExpectedServiceAccount = Me,
            Nonce = sendsNonce ? nonce : null,
        });

        Assert.Equal(expected, await client.PingAsync(Token));
        PipeRefusal[] refused = expected == ServiceLinkState.Connected
            ? []
            : [isWindow ? PipeRefusal.BadNonce : PipeRefusal.NotTheWindow];
        Assert.Equal(refused, refusals);
    }

    [Fact]
    public void The_command_list_is_fixed()
    {
        // P2-19 added the sign-in commands, P2-20 the ways out. None runs anything the window names.
        Assert.Equal(
            [
                "change-password", "guest", "lock-again", "ping", "recovery-unlock", "sign-in", "sign-out",
                "staff-unlock", "state",
            ],
            PipeProtocol.Commands.Order(StringComparer.Ordinal));
    }

    [Fact]
    public void The_nonce_is_not_part_of_any_text_of_a_message_or_of_the_options()
    {
        var nonce = new string('A', 64);
        var message = new PipeMessage { V = 1, Type = PipeProtocol.Ping, Id = Guid.NewGuid(), Nonce = nonce };
        var options = new PipeClientOptions { ExpectedServiceAccount = Me, Nonce = nonce };

        Assert.DoesNotContain(nonce, message.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(nonce, options.ToString(), StringComparison.Ordinal);
        Assert.True(MessageCodec.TryDecode(MessageCodec.Encode(message), out var decoded, out _));
        Assert.Equal(nonce, decoded.Nonce);
    }

    [Fact]
    public void The_window_takes_the_nonce_from_its_environment_also_in_Release()
    {
        var nonce = new string('A', 64);

        var settings = UiSettings.Read(
            name => name == UiSettings.NonceVariable ? nonce : null, Me, allowDevelopmentOverrides: false);

        Assert.Equal(nonce, settings.Pipe.Nonce);
        Assert.Equal(ChildEnvironment.NonceVariable, UiSettings.NonceVariable);
    }

    private static ServiceSettings Settings(bool debug, params (string Key, string Value)[] values) =>
        ServiceSettings.Read(
            new ConfigurationBuilder()
                .AddInMemoryCollection(values.ToDictionary(v => v.Key, v => (string?)v.Value))
                .Build(),
            Me,
            debug);

    [Fact]
    public void A_window_is_started_when_it_runs_as_another_account()
    {
        var window = Settings(false, ("Pipe:ClientSid", Guest.Value)).Window!;

        Assert.False(window.Development);
        Assert.Equal(Path.Combine(AppContext.BaseDirectory, "ClientShell.UI.exe"), window.Program);
        Assert.Null(Settings(false).Window);
        Assert.Null(Settings(true).Window);
    }

    [Fact]
    public void Starting_the_window_without_LocalSystem_is_for_Debug_builds_only()
    {
        Assert.True(Settings(true, ("Window:Program", Program)).Window!.Development);

        Assert.Throws<ArgumentException>(() => Settings(false, ("Window:Program", Program)));
        Assert.Throws<ArgumentException>(() => Settings(true, ("Window:Program", "ClientShell.UI.exe")));
        Assert.Throws<ArgumentException>(
            () => Settings(true, ("Window:Program", Program), ("Pipe:ClientSid", Guest.Value)));
    }

    [Fact]
    public void The_account_cannot_put_code_or_a_false_nonce_into_the_window()
    {
        var account = new Dictionary<string, string>
        {
            ["Path"] = @"C:\Windows",
            ["DOTNET_STARTUP_HOOKS"] = "evil.dll",
            ["dotnet_ROOT"] = @"C:\evil",
            ["CORECLR_ENABLE_PROFILING"] = "1",
            ["COR_PROFILER_PATH"] = "evil.dll",
            ["COMPlus_Something"] = "1",
            ["CLUBSHELL_SERVICE_SID"] = "current",
            ["CLUBSHELL_LAUNCH_NONCE"] = "old",
            ["CLUBSHELL_UI_CULTURE"] = "fil",
        };

        var built = ChildEnvironment.Build(
            account, new Dictionary<string, string> { [ChildEnvironment.NonceVariable] = "new" }, _ => null);

        Assert.Equal(["CLUBSHELL_LAUNCH_NONCE", "Path"], built.Keys);
        Assert.Equal("new", built[ChildEnvironment.NonceVariable]);
        Assert.Equal("A=1\0B=2\0\0", new string(ChildEnvironment.Block(new() { ["B"] = "2", ["A"] = "1" })));
    }

    [Fact]
    public void Machine_folders_and_the_language_come_from_the_service_not_the_account()
    {
        string[] machine = ["windir", "SystemRoot", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"];
        var account = machine.ToDictionary(name => name.ToUpperInvariant(), _ => @"C:\evil");
        account["CLUBSHELL_UI_CULTURE"] = "!!";
        var own = machine.ToDictionary(name => name, name => "own " + name);
        own["CLUBSHELL_UI_CULTURE"] = "fil";

        var built = ChildEnvironment.Build(account, new Dictionary<string, string>(), own.GetValueOrDefault);

        Assert.Equal(own.Count, built.Count);
        Assert.All(own, pair => Assert.Equal(pair.Value, built[pair.Key]));
        // What the service does not have, the account does not supply.
        Assert.Empty(ChildEnvironment.Build(account, new Dictionary<string, string>(), _ => null));
    }

    [Theory]
    [InlineData("!!not a language!!")]
    [InlineData("a-very-long-name-that-no-language-has-at-all-anywhere-in-the-world-xxxxxxxxxxxxxxxxxxxx")]
    public void A_language_that_does_not_exist_is_no_language_and_no_failure(string name)
    {
        var settings = UiSettings.Read(
            variable => variable == "CLUBSHELL_UI_CULTURE" ? name : null, Me, allowDevelopmentOverrides: false);

        Assert.Null(settings.Culture);
    }

    [Fact]
    public async Task The_window_is_answered_while_four_strangers_sit_idle_on_the_pipe()
    {
        const int Window = 1;
        var connections = 0;
        _system.Signed = [new GuestSession(1, Guest, false)];
        _system.NextId = Window;
        // The first four callers are somebody else, the next is the window.
        var supervisor = Supervisor(_ => Interlocked.Increment(ref connections) <= 4 ? Window + 1 : Window);
        supervisor.Tick();
        var refusals = new ConcurrentQueue<PipeRefusal>();
        var name = NewName();
        await using var server = new PipeServer(
            new PipeServerOptions
            {
                PipeName = name,
                ServiceAccount = Me,
                ClientAccount = Me,
                CallerCheck = supervisor,
                MaxConnections = 4,
                // Longer than the client waits: only a drop on connecting frees an instance in time.
                ExchangeTimeout = TimeSpan.FromMinutes(5),
            },
            refusals.Enqueue);
        server.Start();
        var strangers = new List<NamedPipeClientStream>();
        try
        {
            for (var i = 0; i < 4; i++)
            {
                var stranger = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
                strangers.Add(stranger);
                await stranger.ConnectAsync(5000, Token);
            }
            await WaitFor(() => refusals.Count == 4);

            var client = new PipeClient(new PipeClientOptions
            {
                PipeName = name,
                ExpectedServiceAccount = Me,
                Nonce = _system.Started[0].Spec.Variables[ChildEnvironment.NonceVariable],
                Timeout = TimeSpan.FromSeconds(10),
            });

            Assert.Equal(ServiceLinkState.Connected, await client.PingAsync(Token));
            Assert.All(refusals, refusal => Assert.Equal(PipeRefusal.NotTheWindow, refusal));
        }
        finally
        {
            strangers.ForEach(stranger => stranger.Dispose());
        }
    }

    [Fact]
    public void An_administrator_limited_by_UAC_gets_a_window_and_a_warning()
    {
        _system.Signed = [new GuestSession(1, Guest, false, LimitedAdministrator: true)];

        Run(Supervisor(), 10);

        Assert.Single(_system.Started);
        Assert.Single(_log.Lines, line => line.Contains("is an administrator, limited by UAC", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Only_a_requested_stop_of_the_service_closes_the_window(bool requested)
    {
        _system.Signed = [new GuestSession(1, Guest, false)];
        var supervisor = Supervisor();
        supervisor.Tick();
        var stop = new StopRequest();
        using var service = new WindowSupervisionService(supervisor, _log, stop);
        await service.StartAsync(Token);
        if (requested)
        {
            stop.Set();
        }

        await service.StopAsync(Token);

        Assert.Equal(requested, _system.Started[0].Process.Killed);
    }

    [Fact]
    public void Repeated_warnings_take_one_place_each_in_the_buffer_for_the_server()
    {
        var buffer = new HostLogBuffer(_clock);
        using var provider = new HostLogProvider(buffer);
        var logger = provider.CreateLogger("test");
        _system.Signed = [new GuestSession(1, Guest, false)];
        _system.EndAtOnce = true;
        logger.Log(LogLevel.Error, default, "an older error", null, (text, _) => text);
        var supervisor = new WindowSupervisor(_system, Guest, Program, _ => null, _clock, logger);

        Run(supervisor, 3600);

        var sent = buffer.Take();
        Assert.Equal(2, sent.Count);
        Assert.Equal("an older error", sent[0].Message);
    }

    // A real child process of this test, with its own rights: starting it, its environment, its end.
    [Fact]
    public async Task A_process_is_started_with_the_nonce_and_can_be_watched_and_stopped()
    {
        var folder = Directory.CreateTempSubdirectory("club-test-");
        try
        {
            var cmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            var output = Path.Combine(folder.FullName, "environment.txt");
            var variables = new Dictionary<string, string> { [ChildEnvironment.NonceVariable] = new('A', 64) };

            using (var process = WindowsNative.Start(
                null,
                new LaunchSpec(cmd, variables, $"/c set CLUBSHELL_ > \"{output}\""),
                WindowsNative.OwnEnvironment()))
            {
                await WaitFor(() => process.HasExited);
            }
            Assert.Contains(
                "CLUBSHELL_LAUNCH_NONCE=" + new string('A', 64), await File.ReadAllTextAsync(output, Token));

            // Waits for input that never comes, until it is stopped.
            using var waiting = WindowsNative.Start(
                null, new LaunchSpec(cmd, variables, "/k"), WindowsNative.OwnEnvironment());
            using var same = System.Diagnostics.Process.GetProcessById(waiting.Id);
            Assert.False(waiting.HasExited);

            waiting.Kill();

            await WaitFor(() => waiting.HasExited);
            waiting.Kill(); // Once ended, again is harmless.
        }
        finally
        {
            folder.Delete(recursive: true);
        }
    }

    [Fact]
    public void The_sessions_of_this_computer_are_listed()
    {
        using var own = System.Diagnostics.Process.GetCurrentProcess();
        // CI may run the tests in session 0, which counts as disconnected like any other.
        Assert.Contains(own.SessionId, WindowsNative.SignedInSessionIds());
    }

    [Fact]
    public void Warnings_of_one_kind_are_let_through_once_a_minute()
    {
        var throttle = new Throttle(_clock, TimeSpan.FromMinutes(1));

        Assert.True(throttle.Allow("a", out var held));
        Assert.Equal(0, held);
        Assert.False(throttle.Allow("a", out _));
        Assert.False(throttle.Allow("a", out _));
        Assert.True(throttle.Allow("b", out _));
        _clock.Advance(TimeSpan.FromSeconds(60));
        Assert.True(throttle.Allow("a", out held));
        Assert.Equal(2, held);
    }

    private static async Task WaitFor(Func<bool> done)
    {
        var waited = Stopwatch.StartNew();
        while (!done())
        {
            Assert.True(waited.Elapsed < TimeSpan.FromSeconds(30), "Timed out.");
            await Task.Delay(25, Token);
        }
    }

    private sealed class Clock : TimeProvider
    {
        private long _ticks = 1_000_000;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => _ticks;

        public void Advance(TimeSpan by) => _ticks += by.Ticks;
    }

    private sealed class FakeProcess(int id) : IWindowProcess
    {
        public int Id => id;

        public bool HasExited { get; set; }

        public bool Killed { get; private set; }

        public bool Disposed { get; private set; }

        public void Kill()
        {
            Killed = true;
            HasExited = true;
        }

        public void Dispose() => Disposed = true;
    }

    private sealed class FakeSystem : ISessionSystem
    {
        public IReadOnlyList<GuestSession> Signed { get; set; } = [];

        public List<(int Session, SecurityIdentifier Account, LaunchSpec Spec, FakeProcess Process)> Started { get; } = [];

        public int NextId { get; set; } = 100;

        public bool EndAtOnce { get; set; }

        public bool StartFails { get; set; }

        public bool ListFails { get; set; }

        public IReadOnlyList<GuestSession> Sessions() =>
            ListFails ? throw new System.ComponentModel.Win32Exception(1314) : Signed;

        public IWindowProcess Start(int sessionId, SecurityIdentifier account, LaunchSpec spec)
        {
            if (StartFails)
            {
                throw new InvalidOperationException("made up");
            }
            var process = new FakeProcess(NextId++) { HasExited = EndAtOnce };
            Started.Add((sessionId, account, spec, process));
            return process;
        }
    }

    private sealed class ListLogger : ILogger
    {
        public List<string> Lines { get; } = [];

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter) => Lines.Add(formatter(state, exception));
    }
}
