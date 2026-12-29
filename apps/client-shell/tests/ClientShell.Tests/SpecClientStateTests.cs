using ClientShell.Core;
using ClientShell.Service;
using Club.Contracts;
using Club.WindowsShared;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClientShell.Tests;

/// <summary>P2-17, from the acceptance criteria and ADR 0024 and 0026.</summary>
public sealed class SpecClientStateTests
{
    private static readonly DateTimeOffset Server = new(2026, 12, 29, 6, 0, 0, TimeSpan.Zero);

    /// <summary>A monotonic timer and a wall clock that move apart.</summary>
    private sealed class Clock : TimeProvider
    {
        private long _ticks = 1000;

        public DateTimeOffset Wall { get; set; } = Server;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => _ticks;

        public override DateTimeOffset GetUtcNow() => Wall;

        public void Pass(double seconds) => _ticks += (long)(seconds * TimeSpan.TicksPerSecond);
    }

    private static HostConfigData Config(StationLockMode mode = StationLockMode.Lock_on, int timeout = 180) => new()
    {
        StationId = Guid.NewGuid(),
        StationNumber = 7,
        StationName = "PC-07",
        LockMode = mode,
        GuestSignInEnabled = true,
        OfflineTimeoutSeconds = timeout,
    };

    private static SeatSession Session(Guid? id = null, int minutesAgo = 0) => new()
    {
        SessionId = id ?? Guid.NewGuid(),
        CustomerKind = CustomerKind.Member,
        DisplayName = "Juan",
        StartedAt = Server.AddMinutes(-minutesAgo),
    };

    private static HostSeatStateData Seat(SeatSession? session = null, bool staffLocked = false, bool maintenance = false) =>
        new() { ServerTime = Server, Session = session, StaffLocked = staffLocked, Maintenance = maintenance };

    private static ClientStateMachine Online(
        Clock clock, HostSeatStateData seat, StationLockMode mode = StationLockMode.Lock_on, bool image = false, int timeout = 180)
    {
        var machine = new ClientStateMachine(image, clock);
        machine.ServerContact();
        machine.Configure(Config(mode, timeout));
        machine.SeatState(seat);
        return machine;
    }

    private static void Shows(ClientStateMachine machine, ClientPhase phase, bool locked)
    {
        var snapshot = machine.Snapshot();
        Assert.Equal(phase, snapshot.Phase);
        Assert.Equal(locked, snapshot.ScreenLocked);
    }

    [Fact]
    public void Start_up_with_the_image_lock_on_covers_the_screen_while_searching() =>
        Shows(new ClientStateMachine(true, new Clock()), ClientPhase.SearchingForServer, true);

    [Fact]
    public void Start_up_with_the_image_lock_off_leaves_the_pc_open_while_searching()
    {
        var machine = new ClientStateMachine(false, new Clock());
        Shows(machine, ClientPhase.LockOff, false);
        Assert.Equal(ClientPhase.SearchingForServer, machine.Snapshot().Situation);
    }

    [Theory]
    [InlineData(false, StationLockMode.Follow_image, false)]
    [InlineData(true, StationLockMode.Follow_image, true)]
    [InlineData(false, StationLockMode.Lock_on, true)]
    [InlineData(true, StationLockMode.Lock_on, true)]
    [InlineData(false, StationLockMode.Lock_off, false)]
    [InlineData(true, StationLockMode.Lock_off, false)]
    public void The_seats_switch_applies_once_the_server_answers(bool image, StationLockMode mode, bool locked)
    {
        var machine = Online(new Clock(), Seat(), mode, image);
        Shows(machine, locked ? ClientPhase.Locked : ClientPhase.LockOff, locked);
        Assert.Equal(ClientPhase.Locked, machine.Snapshot().Situation);
    }

    [Fact]
    public void Signed_in_staff_locked_and_maintenance_follow_the_seat_state()
    {
        var session = Session();
        var machine = Online(new Clock(), Seat(session));
        Shows(machine, ClientPhase.SignedIn, false);
        machine.SeatState(Seat(session, staffLocked: true));
        Shows(machine, ClientPhase.StaffLocked, true);
        machine.SeatState(Seat(session));
        Shows(machine, ClientPhase.SignedIn, false);
        machine.SeatState(Seat());
        Shows(machine, ClientPhase.Locked, true);
        machine.SeatState(Seat(maintenance: true));
        Assert.Equal(ClientPhase.Maintenance, machine.Snapshot().Phase);
    }

    [Fact]
    public void Unlocking_never_opens_a_pc_without_a_session()
    {
        var machine = Online(new Clock(), Seat(staffLocked: true));
        Shows(machine, ClientPhase.StaffLocked, true);
        machine.SeatState(Seat());
        Shows(machine, ClientPhase.Locked, true);
    }

    [Fact]
    public void Staff_mode_opens_the_screen_until_it_is_left()
    {
        var machine = new ClientStateMachine(true, new Clock());
        machine.EnterStaffMode();
        Shows(machine, ClientPhase.StaffMode, false);
        machine.LeaveStaffMode();
        Shows(machine, ClientPhase.SearchingForServer, true);
    }

    [Theory]
    [InlineData(RefusalReason.Blocked)]
    [InlineData(RefusalReason.Removed)]
    [InlineData(RefusalReason.OtherBranch)]
    [InlineData(RefusalReason.ClientTooOld)]
    public void A_refused_pc_says_so_keeps_its_lock_and_recovers(RefusalReason reason)
    {
        var machine = Online(new Clock(), Seat(Session()));
        machine.Refuse(reason);
        machine.Disconnected();
        Shows(machine, ClientPhase.Refused, true);
        Assert.Equal(reason, machine.Snapshot().Refusal);
        Assert.Null(machine.Snapshot().Session);

        machine.ServerContact();
        machine.Configure(Config());
        machine.SeatState(Seat());
        Shows(machine, ClientPhase.Locked, true);
        Assert.Null(machine.Snapshot().Refusal);
    }

    [Theory]
    [InlineData(180)]
    [InlineData(60)]
    [InlineData(600)]
    public void With_no_server_contact_for_the_offline_timeout_it_locks(int timeout)
    {
        var clock = new Clock();
        var machine = Online(clock, Seat(Session()), timeout: timeout);
        machine.Disconnected();
        Shows(machine, ClientPhase.OfflineGrace, false);
        clock.Pass(timeout - 1);
        Shows(machine, ClientPhase.OfflineGrace, false);
        clock.Pass(1);
        Shows(machine, ClientPhase.SearchingForServer, true);
    }

    [Fact]
    public void A_silent_connection_that_never_reports_itself_closed_also_locks()
    {
        var clock = new Clock();
        var machine = Online(clock, Seat(Session()));
        clock.Pass(29);
        Shows(machine, ClientPhase.SignedIn, false);
        clock.Pass(151);
        Shows(machine, ClientPhase.SearchingForServer, true);
    }

    [Fact]
    public void Each_message_from_the_server_restarts_the_offline_timeout()
    {
        var clock = new Clock();
        var machine = Online(clock, Seat(Session()));
        for (var i = 0; i < 100; i++)
        {
            clock.Pass(10);
            machine.ServerContact();
        }
        Shows(machine, ClientPhase.SignedIn, false);
    }

    [Fact]
    public void Disconnecting_late_does_not_add_to_the_offline_timeout()
    {
        var clock = new Clock();
        var machine = Online(clock, Seat(Session()));
        clock.Pass(100);
        machine.Disconnected();
        clock.Pass(80);
        Assert.True(machine.Snapshot().ScreenLocked);
    }

    [Theory]
    [InlineData(-365 * 24)]
    [InlineData(-1)]
    [InlineData(1)]
    [InlineData(365 * 24)]
    public void Changing_the_pcs_clock_changes_nothing(int hours)
    {
        var clock = new Clock();
        var machine = Online(clock, Seat(Session(minutesAgo: 10)));
        clock.Wall = Server.AddHours(hours);
        clock.Pass(20);
        Assert.Equal(TimeSpan.FromSeconds(620), machine.Snapshot().SessionElapsed);
        machine.Disconnected();
        clock.Pass(159);
        Shows(machine, ClientPhase.OfflineGrace, false);
        clock.Pass(1);
        Shows(machine, ClientPhase.SearchingForServer, true);
    }

    [Fact]
    public void Offline_nobody_is_let_in_and_a_staff_lock_stays()
    {
        var clock = new Clock();
        var empty = Online(clock, Seat());
        empty.Disconnected();
        Assert.True(empty.Snapshot().ScreenLocked);

        var staffLocked = Online(clock, Seat(Session(), staffLocked: true));
        staffLocked.Disconnected();
        Assert.True(staffLocked.Snapshot().ScreenLocked);
    }

    [Fact]
    public void A_session_the_server_still_holds_comes_back_after_the_offline_lock()
    {
        var clock = new Clock();
        var session = Session();
        var machine = Online(clock, Seat(session));
        machine.Disconnected();
        clock.Pass(400);
        Shows(machine, ClientPhase.SearchingForServer, true);

        machine.ServerContact();
        machine.Configure(Config());
        machine.SeatState(Seat(session));
        Shows(machine, ClientPhase.SignedIn, false);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void A_sign_out_locks_at_once_and_is_kept_until_reported(bool offline)
    {
        var session = Session();
        var machine = Online(new Clock(), Seat(session));
        if (offline)
        {
            machine.Disconnected();
        }
        machine.SignOut();

        Assert.True(machine.Snapshot().ScreenLocked);
        Assert.Null(machine.Snapshot().Session);
        Assert.Equal([session.SessionId], machine.UnreportedSignOuts);

        // The server has not heard yet and sends the old session again after reconnecting.
        machine.ServerContact();
        machine.Configure(Config());
        machine.SeatState(Seat(session));
        Assert.True(machine.Snapshot().ScreenLocked);
        Assert.Null(machine.Snapshot().Session);

        machine.SignOutReported(session.SessionId);
        Assert.Empty(machine.UnreportedSignOuts);
    }

    [Fact]
    public void A_late_report_does_not_hide_the_next_session()
    {
        var first = Session();
        var machine = Online(new Clock(), Seat(first));
        machine.Disconnected();
        machine.SignOut();
        machine.ServerContact();
        machine.SeatState(Seat(Session()));
        Shows(machine, ClientPhase.SignedIn, false);
        Assert.Contains(first.SessionId, machine.UnreportedSignOuts);
    }

    [Fact]
    public void Signing_out_twice_or_with_nobody_in_reports_nothing_extra()
    {
        var machine = Online(new Clock(), Seat());
        machine.SignOut();
        Assert.Empty(machine.UnreportedSignOuts);
        machine.SeatState(Seat(Session()));
        machine.SignOut();
        machine.SignOut();
        Assert.Single(machine.UnreportedSignOuts);
    }

    [Fact]
    public async Task The_sign_out_made_offline_is_reported_after_reconnecting_until_it_succeeds()
    {
        var cancel = TestContext.Current.CancellationToken;
        var session = Session();
        var reports = new List<Guid>();
        var serverThere = false;
        var machine = new ClientStateMachine(true, new Clock());
        var agent = new ClientAgent(
            machine,
            (id, _) =>
            {
                if (!serverThere)
                {
                    throw new HttpRequestException("no server");
                }
                reports.Add(id);
                return Task.CompletedTask;
            },
            NullLogger.Instance);
        agent.Connected();
        agent.Contact();
        agent.Configured(Config());
        agent.SeatChanged(Seat(session));
        agent.Disconnected();

        agent.SignOut();
        Assert.True(agent.Snapshot().ScreenLocked);
        await agent.TickAsync(cancel);
        Assert.Empty(reports);

        serverThere = true;
        agent.Connected();
        agent.Contact();
        await agent.TickAsync(cancel);
        await agent.TickAsync(cancel);
        Assert.Equal([session.SessionId], reports);
    }

    [Fact]
    public void Only_warnings_and_errors_are_sent_on_and_an_exception_only_by_its_type()
    {
        var buffer = new HostLogBuffer(TimeProvider.System);
        using var provider = new HostLogProvider(buffer);
        var logger = provider.CreateLogger("spec");
#pragma warning disable CA1848, CA2254 // A test needs no log delegates.
        logger.LogInformation("information");
        logger.LogDebug("debug");
        logger.LogWarning("the pipe name was taken");
        logger.LogError(new InvalidOperationException("password=hunter2"), "it failed");
#pragma warning restore CA1848, CA2254

        var entries = buffer.Take();
        Assert.Equal(2, entries.Count);
        Assert.Equal(HostLogLevel.Warning, entries[0].Level);
        Assert.Equal(HostLogLevel.Error, entries[1].Level);
        Assert.DoesNotContain("hunter2", entries[1].Message, StringComparison.Ordinal);
    }
}
