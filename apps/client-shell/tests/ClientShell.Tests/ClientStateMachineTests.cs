using ClientShell.Core;
using Club.Contracts;
using Xunit;

namespace ClientShell.Tests;

public class ClientStateMachineTests
{
    private sealed class FakeTime : TimeProvider
    {
        private long _ticks = 1_000_000;

        public DateTimeOffset WallClock { get; set; } = new(2026, 12, 29, 8, 0, 0, TimeSpan.Zero);

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => _ticks;

        public override DateTimeOffset GetUtcNow() => WallClock;

        public void Advance(double seconds) => _ticks += (long)(seconds * TimeSpan.TicksPerSecond);
    }

    private static readonly DateTimeOffset ServerNow = new(2026, 12, 29, 1, 0, 0, TimeSpan.Zero);

    private readonly FakeTime _time = new();

    private ClientStateMachine Machine(bool lockByDefault = true) => new(lockByDefault, _time);

    private static HostConfigData Config(StationLockMode mode = StationLockMode.Follow_image, int timeout = 180) => new()
    {
        StationId = Guid.NewGuid(),
        StationNumber = 7,
        StationName = "PC-07",
        LockMode = mode,
        GuestSignInEnabled = true,
        OfflineTimeoutSeconds = timeout,
    };

    private static SeatSession Session() => new()
    {
        SessionId = Guid.NewGuid(),
        CustomerKind = CustomerKind.Member,
        DisplayName = "Juan",
        StartedAt = ServerNow.AddMinutes(-5),
    };

    private static HostSeatStateData State(SeatSession? session = null, bool staffLocked = false, bool maintenance = false) =>
        new() { ServerTime = ServerNow, Session = session, StaffLocked = staffLocked, Maintenance = maintenance };

    private ClientStateMachine SignedIn(out SeatSession session, int timeout = 180)
    {
        var machine = Machine();
        session = Session();
        machine.Configure(Config(timeout: timeout));
        machine.SeatState(State(session));
        return machine;
    }

    [Fact]
    public void It_starts_searching_and_locked_when_the_image_says_lock()
    {
        var snapshot = Machine().Snapshot();

        Assert.Equal(ClientPhase.SearchingForServer, snapshot.Phase);
        Assert.True(snapshot.ScreenLocked);
    }

    [Fact]
    public void It_starts_unlocked_when_the_image_says_no_lock()
    {
        var snapshot = Machine(lockByDefault: false).Snapshot();

        Assert.Equal(ClientPhase.LockOff, snapshot.Phase);
        Assert.Equal(ClientPhase.SearchingForServer, snapshot.Situation);
        Assert.False(snapshot.ScreenLocked);
    }

    [Theory]
    [InlineData(false, StationLockMode.Lock_on, true)]
    [InlineData(true, StationLockMode.Lock_off, false)]
    [InlineData(true, StationLockMode.Follow_image, true)]
    [InlineData(false, StationLockMode.Follow_image, false)]
    public void Once_the_server_answers_the_seats_switch_applies(bool image, StationLockMode seat, bool locked)
    {
        var machine = Machine(image);
        machine.Configure(Config(seat));
        machine.SeatState(State());

        Assert.Equal(locked, machine.Snapshot().ScreenLocked);
        Assert.Equal(locked ? ClientPhase.Locked : ClientPhase.LockOff, machine.Snapshot().Phase);
    }

    [Fact]
    public void The_seats_switch_stays_when_the_server_is_lost()
    {
        var machine = Machine(lockByDefault: true);
        machine.Configure(Config(StationLockMode.Lock_off));
        machine.SeatState(State());
        machine.Disconnected();
        _time.Advance(1000);

        Assert.False(machine.Snapshot().ScreenLocked);
    }

    [Fact]
    public void A_session_from_the_server_opens_the_screen_and_counts_from_server_times()
    {
        var machine = SignedIn(out var session);
        _time.Advance(10);

        var snapshot = machine.Snapshot();

        Assert.Equal(ClientPhase.SignedIn, snapshot.Phase);
        Assert.False(snapshot.ScreenLocked);
        Assert.Same(session, snapshot.Session);
        Assert.Equal(TimeSpan.FromSeconds(310), snapshot.SessionElapsed);
    }

    [Theory]
    [InlineData(true, false, ClientPhase.StaffLocked)]
    [InlineData(false, true, ClientPhase.Maintenance)]
    public void Staff_lock_and_maintenance_keep_the_screen_locked(bool staffLocked, bool maintenance, ClientPhase phase)
    {
        var machine = Machine();
        machine.SeatState(State(staffLocked: staffLocked, maintenance: maintenance));

        Assert.Equal(phase, machine.Snapshot().Phase);
        Assert.True(machine.Snapshot().ScreenLocked);
    }

    [Fact]
    public void A_staff_lock_covers_a_running_session()
    {
        var machine = SignedIn(out var session);
        machine.SeatState(State(session, staffLocked: true));

        Assert.Equal(ClientPhase.StaffLocked, machine.Snapshot().Phase);
        Assert.True(machine.Snapshot().ScreenLocked);
    }

    [Theory]
    [InlineData(60)]
    [InlineData(180)]
    [InlineData(600)]
    public void Without_the_server_a_session_runs_until_the_timeout_and_then_locks(int timeout)
    {
        var machine = SignedIn(out _, timeout);
        machine.Disconnected();
        _time.Advance(timeout - 1);

        Assert.Equal(ClientPhase.OfflineGrace, machine.Snapshot().Phase);
        Assert.False(machine.Snapshot().ScreenLocked);

        _time.Advance(1);

        Assert.Equal(ClientPhase.SearchingForServer, machine.Snapshot().Phase);
        Assert.True(machine.Snapshot().ScreenLocked);
        Assert.Null(machine.Snapshot().Session);
    }

    [Fact]
    public void A_silent_connection_counts_as_lost_without_being_closed()
    {
        var machine = SignedIn(out _);
        _time.Advance(30);
        Assert.Equal(ClientPhase.OfflineGrace, machine.Snapshot().Phase);

        _time.Advance(150);
        Assert.True(machine.Snapshot().ScreenLocked);
    }

    [Theory]
    [InlineData(-3)]
    [InlineData(3)]
    public void Changing_the_PCs_clock_changes_nothing(int days)
    {
        var machine = SignedIn(out _);
        machine.Disconnected();
        _time.WallClock = _time.WallClock.AddDays(days);

        var snapshot = machine.Snapshot();

        Assert.Equal(ClientPhase.OfflineGrace, snapshot.Phase);
        Assert.Equal(TimeSpan.FromMinutes(5), snapshot.SessionElapsed);
    }

    [Theory]
    [InlineData(0, 60)]
    [InlineData(int.MaxValue, 600)]
    public void A_timeout_outside_the_contracts_range_is_brought_inside_it(int sent, int used)
    {
        var machine = SignedIn(out _, sent);
        _time.Advance(used - 1);
        Assert.False(machine.Snapshot().ScreenLocked);

        _time.Advance(1);
        Assert.True(machine.Snapshot().ScreenLocked);
    }

    [Fact]
    public void Coming_back_within_the_timeout_resumes_the_session()
    {
        var machine = SignedIn(out var session);
        machine.Disconnected();
        _time.Advance(100);
        machine.SeatState(State(session));

        Assert.Equal(ClientPhase.SignedIn, machine.Snapshot().Phase);
    }

    [Fact]
    public void A_late_message_does_not_bring_back_a_session_that_ran_out()
    {
        var machine = SignedIn(out var session);
        _time.Advance(500);
        machine.ServerContact();

        Assert.Equal(ClientPhase.Locked, machine.Snapshot().Phase);

        // Only the server's seat state can open the PC again.
        machine.SeatState(State(session));
        Assert.Equal(ClientPhase.SignedIn, machine.Snapshot().Phase);
    }

    [Fact]
    public void Signing_out_offline_locks_at_once_and_is_kept_to_be_reported()
    {
        var machine = SignedIn(out var session);
        machine.Disconnected();

        machine.SignOut();

        Assert.True(machine.Snapshot().ScreenLocked);
        Assert.Equal([session.SessionId], machine.UnreportedSignOuts);

        // The server still has the session when the PC is back: it stays locked.
        machine.SeatState(State(session));
        Assert.True(machine.Snapshot().ScreenLocked);
        Assert.Equal([session.SessionId], machine.UnreportedSignOuts);

        machine.SignOutReported(session.SessionId);
        Assert.Empty(machine.UnreportedSignOuts);
        machine.SeatState(State(session));
        Assert.True(machine.Snapshot().ScreenLocked);
    }

    [Fact]
    public void Signing_out_twice_is_reported_once_and_the_next_session_opens()
    {
        var machine = SignedIn(out _);
        machine.SignOut();
        machine.SignOut();

        Assert.Single(machine.UnreportedSignOuts);
        machine.SeatState(State(Session()));
        Assert.Equal(ClientPhase.SignedIn, machine.Snapshot().Phase);
    }

    [Theory]
    [InlineData(RefusalReason.Blocked)]
    [InlineData(RefusalReason.Removed)]
    [InlineData(RefusalReason.OtherBranch)]
    [InlineData(RefusalReason.ClientTooOld)]
    public void A_refused_PC_locks_and_says_why(RefusalReason reason)
    {
        var machine = SignedIn(out _);

        machine.Refuse(reason);

        var snapshot = machine.Snapshot();
        Assert.Equal(ClientPhase.Refused, snapshot.Phase);
        Assert.Equal(reason, snapshot.Refusal);
        Assert.True(snapshot.ScreenLocked);
        Assert.Null(snapshot.Session);

        machine.SeatState(State());
        Assert.Equal(ClientPhase.Locked, machine.Snapshot().Phase);
    }

    [Fact]
    public void Staff_mode_opens_the_screen_until_it_is_left_or_staff_lock_it()
    {
        var machine = Machine();
        machine.EnterStaffMode();

        Assert.Equal(ClientPhase.StaffMode, machine.Snapshot().Phase);
        Assert.False(machine.Snapshot().ScreenLocked);

        machine.LeaveStaffMode();
        Assert.True(machine.Snapshot().ScreenLocked);

        machine.EnterStaffMode();
        machine.SeatState(State(staffLocked: true));
        Assert.Equal(ClientPhase.StaffLocked, machine.Snapshot().Phase);
    }
}
