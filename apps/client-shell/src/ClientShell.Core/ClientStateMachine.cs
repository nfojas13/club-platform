using Club.Contracts;

namespace ClientShell.Core;

/// <summary>
/// Turns what the server last said, and how long ago, into what the PC shows (ADR 0024, 0026). It
/// decides nothing about sessions: it only locks earlier than the server would. No I/O, and time
/// comes only from <see cref="TimeProvider.GetTimestamp"/>, so changing the PC's clock changes
/// nothing. Not thread safe.
/// </summary>
public sealed class ClientStateMachine
{
    public static readonly TimeSpan DefaultOfflineTimeout = TimeSpan.FromSeconds(180);

    /// <summary>Silence after which the server counts as not answering (three missed heartbeats).</summary>
    public static readonly TimeSpan SilenceLimit = TimeSpan.FromSeconds(30);

    private readonly bool _lockByDefault;
    private readonly TimeProvider _time;
    private readonly HashSet<Guid> _signedOut = [];
    private readonly List<Guid> _unreported = [];
    private readonly HashSet<Guid> _offline = [];

    private HostConfigData? _config;
    private SeatSession? _session;
    private TimeSpan _elapsedWhenReceived;
    private long _receivedAt;
    private long? _lastContact;
    private bool _connected;
    private bool _staffLocked;
    private bool _maintenance;
    private bool _staffMode;
    private RefusalReason? _refusal;

    /// <param name="lockByDefault">The image's lock default. It applies until the server says otherwise.</param>
    /// <param name="time">Only its monotonic timestamp is used.</param>
    public ClientStateMachine(bool lockByDefault, TimeProvider time)
    {
        ArgumentNullException.ThrowIfNull(time);
        _lockByDefault = lockByDefault;
        _time = time;
    }

    /// <summary>Sign-outs made here that the server has not yet been told about.</summary>
    public IReadOnlyList<Guid> UnreportedSignOuts => [.. _unreported];

    private TimeSpan OfflineTimeout => _config is null
        ? DefaultOfflineTimeout
        // The contract's range. A wrong value must not switch the timeout off.
        : TimeSpan.FromSeconds(Math.Clamp(_config.OfflineTimeoutSeconds, 60, 600));

    public bool GuestSignInEnabled => _config?.GuestSignInEnabled ?? false;

    public bool LockEnabled => _config?.LockMode switch
    {
        StationLockMode.Lock_on => true,
        StationLockMode.Lock_off => false,
        _ => _lockByDefault,
    };

    /// <summary>Any message from the verified server.</summary>
    public void ServerContact()
    {
        // First, so that a late message cannot bring back a session that already ran out.
        Expire();
        _lastContact = _time.GetTimestamp();
        _connected = true;
        _refusal = null;
    }

    /// <summary>The connection is gone. A session keeps running until the offline timeout.</summary>
    public void Disconnected() => _connected = false;

    public void Configure(HostConfigData config)
    {
        ArgumentNullException.ThrowIfNull(config);
        ServerContact();
        _config = config;
    }

    public void SeatState(HostSeatStateData state)
    {
        ArgumentNullException.ThrowIfNull(state);
        ServerContact();
        // A new staff lock closes staff mode.
        if (state.StaffLocked && !_staffLocked)
        {
            _staffMode = false;
        }
        _staffLocked = state.StaffLocked;
        _maintenance = state.Maintenance;
        // A session signed out here stays signed out, whatever a message already on its way says.
        _session = state.Session is { } session && !_signedOut.Contains(session.SessionId) ? session : null;
        if (_session is not null)
        {
            var elapsed = state.ServerTime - _session.StartedAt;
            _elapsedWhenReceived = elapsed > TimeSpan.Zero ? elapsed : TimeSpan.Zero;
            _receivedAt = _time.GetTimestamp();
        }
    }

    public void Refuse(RefusalReason reason)
    {
        _refusal = reason;
        _connected = false;
        _session = null;
        _staffLocked = false;
        _maintenance = false;
    }

    /// <summary>The user ends their session. The PC locks at once, with or without the server.</summary>
    public void SignOut()
    {
        Expire();
        if (_session is { } session && _signedOut.Add(session.SessionId))
        {
            _unreported.Add(session.SessionId);
            if (!Online)
            {
                _offline.Add(session.SessionId);
            }
        }
        _session = null;
    }

    /// <summary>Whether that sign-out was made, or had to wait, while the server was unreachable.</summary>
    public bool SignedOutOffline(Guid sessionId) => _offline.Contains(sessionId);

    /// <summary>The report of a sign-out did not reach the server.</summary>
    public void SignOutNotDelivered(Guid sessionId) => _offline.Add(sessionId);

    public void SignOutReported(Guid sessionId) => _unreported.Remove(sessionId);

    /// <summary>Only after a staff or recovery code was accepted.</summary>
    public void EnterStaffMode() => _staffMode = true;

    public void LeaveStaffMode() => _staffMode = false;

    public ClientSnapshot Snapshot()
    {
        Expire();
        var situation = Situation();
        var lockEnabled = LockEnabled;
        var open = situation is ClientPhase.SignedIn or ClientPhase.OfflineGrace or ClientPhase.StaffMode;
        return new ClientSnapshot(
            lockEnabled || situation == ClientPhase.StaffMode ? situation : ClientPhase.LockOff,
            situation,
            lockEnabled && !open,
            _session,
            _session is null ? null : _elapsedWhenReceived + _time.GetElapsedTime(_receivedAt),
            _refusal);
    }

    private ClientPhase Situation()
    {
        if (_staffMode)
        {
            return ClientPhase.StaffMode;
        }
        if (_refusal is not null)
        {
            return ClientPhase.Refused;
        }
        var online = Online;
        // Without a session there is nothing to keep running: while offline nobody can sign in.
        if (_lastContact is null || (_session is null && !online))
        {
            return ClientPhase.SearchingForServer;
        }
        if (_staffLocked)
        {
            return ClientPhase.StaffLocked;
        }
        if (_session is not null)
        {
            return online ? ClientPhase.SignedIn : ClientPhase.OfflineGrace;
        }
        return _maintenance ? ClientPhase.Maintenance : ClientPhase.Locked;
    }

    private bool Online =>
        _connected && _lastContact is { } last && _time.GetElapsedTime(last) < SilenceLimit;

    private void Expire()
    {
        if (_lastContact is { } last && _time.GetElapsedTime(last) >= OfflineTimeout)
        {
            _connected = false;
            _session = null;
            _staffLocked = false;
            _maintenance = false;
        }
    }
}
