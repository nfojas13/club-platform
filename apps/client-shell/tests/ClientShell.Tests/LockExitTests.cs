// P2-20: the ways out of the lock (ADR 0026). No test starts a window, needs LocalSystem or covers a
// screen: processes, sessions and time are made up.
using System.IO.Pipes;
using System.Security.Claims;
using System.Security.Principal;
using ClientShell.Core;
using ClientShell.Ipc;
using ClientShell.Service;
using ClientShell.UI;
using Club.Contracts;
using Club.WindowsShared;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClientShell.Tests;

public class LockExitTests
{
    private const string Program = @"C:\club\ClientShell.UI.exe";
    private const string FakeStaffCode = "made-up-code";

    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;
    private static readonly SecurityIdentifier Guest = new("S-1-5-21-1111111111-2222222222-3333333333-1001");
    private static readonly SecurityIdentifier Other = new("S-1-5-21-1111111111-2222222222-3333333333-1002");

    // Made anew at every run: no code or hash is ever in the repository.
    private static readonly string Code = RecoveryCodeHash.NewCode();
    private static readonly string Hash = RecoveryCodeHash.Create(Code);

    private readonly Clock _clock = new();
    private readonly List<(string Path, object? Body)> _posts = [];
    private Exception? _refuse;

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static string NewName() => "club-exit-" + Guid.NewGuid().ToString("N");

    // ---- the recovery code ----

    [Fact]
    public void A_recovery_code_is_20_characters_and_only_its_salted_slow_hash_is_stored()
    {
        Assert.Matches("^([0-9A-HJKMNP-TV-Z]{5}-){3}[0-9A-HJKMNP-TV-Z]{5}$", Code);
        Assert.NotEqual(Code, RecoveryCodeHash.NewCode());

        var parts = Hash.Split('$');
        Assert.Equal("PBKDF2-SHA256", parts[0]);
        Assert.True(int.Parse(parts[1], System.Globalization.CultureInfo.InvariantCulture) >= 600_000);
        Assert.DoesNotContain(Code.Replace("-", "", StringComparison.Ordinal), Hash, StringComparison.Ordinal);
        // Another salt each time.
        Assert.NotEqual(Hash, RecoveryCodeHash.Create(Code));
    }

    [Fact]
    public void The_recovery_code_is_taken_as_typed_and_nothing_else_is()
    {
        var stored = RecoveryCodeHash.Parse(Hash);

        Assert.True(stored.Matches(Code));
        Assert.True(stored.Matches($"  {Code.Replace("-", "", StringComparison.Ordinal)} "));
        Assert.True(stored.Matches(Code.Replace('0', 'o').Replace('1', 'l').Replace('-', ' ')));
        Assert.False(stored.Matches(RecoveryCodeHash.NewCode()));
        Assert.False(stored.Matches(Code[..^1]));
        Assert.False(stored.Matches(""));
    }

    [Theory]
    [InlineData("")]
    [InlineData("plain text")]
    [InlineData("PBKDF2-SHA256$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")]
    [InlineData("PBKDF2-SHA256$600000$AAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")]
    [InlineData("PBKDF2-SHA256$2000000000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")]
    public void A_hash_that_is_not_one_is_refused(string text)
    {
        Assert.Throws<ArgumentException>(() => RecoveryCodeHash.Parse(text));
    }

    [Fact]
    public void Five_wrong_recovery_codes_then_a_wait_that_the_PC_clock_cannot_shorten()
    {
        var check = new RecoveryCodeCheck(RecoveryCodeHash.Parse(Hash), _clock);
        for (var i = 0; i < 5; i++)
        {
            Assert.Equal(RecoveryResult.Wrong, check.Check("wrong"));
        }

        Assert.Equal(RecoveryResult.Wait, check.Check(Code));
        _clock.Pass(299);
        Assert.Equal(RecoveryResult.Wait, check.Check(Code));
        _clock.Pass(1);
        Assert.Equal(RecoveryResult.Accepted, check.Check(Code));
    }

    [Fact]
    public void The_hash_comes_from_the_settings_of_the_image()
    {
        ServiceSettings Read(string? hash) => ServiceSettings.Read(
            new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?> { ["Recovery:CodeHash"] = hash })
                .Build(),
            Me);

        Assert.True(Read(Hash).RecoveryHash!.Matches(Code));
        Assert.Null(Read(null).RecoveryHash);
        Assert.Throws<ArgumentException>(() => Read("nonsense"));
        Assert.DoesNotContain(Hash.Split('$')[3], Read(Hash).ToString(), StringComparison.Ordinal);
    }

    // ---- unlocking through the service ----

    [Fact]
    public async Task The_recovery_code_unlocks_right_after_boot_with_no_server_and_is_sent_nowhere()
    {
        var (agent, handler) = Service();

        var reply = await handler.HandleAsync(Message(PipeProtocol.RecoveryUnlock, Code), Token);

        Assert.Equal(PipeOutcome.Ok, reply.Outcome);
        Assert.Equal(ClientPhase.StaffMode, reply.View.Situation);
        Assert.False(reply.View.ScreenLocked);
        Assert.False(agent.Snapshot().ScreenLocked);
        Assert.Empty(_posts);
    }

    [Fact]
    public async Task Without_a_stored_hash_there_is_no_recovery_code()
    {
        var (_, handler) = Service(withRecovery: false);

        var reply = await handler.HandleAsync(Message(PipeProtocol.RecoveryUnlock, Code), Token);

        Assert.Equal(PipeOutcome.NoRecoveryCode, reply.Outcome);
        Assert.True(reply.View.ScreenLocked);
    }

    [Fact]
    public async Task The_staff_code_goes_to_the_server_and_only_its_yes_unlocks()
    {
        var (agent, handler) = Service();
        Online(agent);

        var reply = await handler.HandleAsync(Message(PipeProtocol.StaffUnlock, FakeStaffCode), Token);

        Assert.Equal(PipeOutcome.Ok, reply.Outcome);
        Assert.False(reply.View.ScreenLocked);
        var post = Assert.Single(_posts);
        Assert.Equal("client/staff-unlock", post.Path);
        Assert.Equal(FakeStaffCode, Assert.IsType<StaffUnlockRequest>(post.Body).StaffCode);
    }

    [Theory]
    [InlineData(403, "invalid_staff_code", PipeOutcome.WrongCode)]
    [InlineData(409, "staff_code_not_set", PipeOutcome.NoStaffCode)]
    [InlineData(429, "rate_limited", PipeOutcome.TooManyAttempts)]
    [InlineData(409, "station_offline", PipeOutcome.Offline)]
    [InlineData(401, "device_blocked", PipeOutcome.AskStaff)]
    public async Task A_staff_code_the_server_does_not_take_leaves_the_PC_locked(
        int status, string code, PipeOutcome outcome)
    {
        var (agent, handler) = Service();
        Online(agent);
        _refuse = new ServerRefusedException(status, code);

        var reply = await handler.HandleAsync(Message(PipeProtocol.StaffUnlock, FakeStaffCode), Token);

        Assert.Equal(outcome, reply.Outcome);
        Assert.True(reply.View.ScreenLocked);
    }

    [Fact]
    public async Task Without_a_server_the_staff_code_does_not_unlock()
    {
        var (_, handler) = Service();
        _refuse = new HttpRequestException("made up");

        var reply = await handler.HandleAsync(Message(PipeProtocol.StaffUnlock, FakeStaffCode), Token);

        Assert.Equal(PipeOutcome.Offline, reply.Outcome);
        Assert.True(reply.View.ScreenLocked);
    }

    [Fact]
    public async Task Staff_lock_the_PC_again_and_nobody_playing_is_unlocked_over()
    {
        var (agent, handler) = Service();
        Online(agent);
        var notYet = await handler.HandleAsync(Message(PipeProtocol.LockAgain), Token);
        Assert.Equal(PipeOutcome.NotAllowed, notYet.Outcome);

        await handler.HandleAsync(Message(PipeProtocol.RecoveryUnlock, Code), Token);
        var locked = await handler.HandleAsync(Message(PipeProtocol.LockAgain), Token);

        Assert.Equal(PipeOutcome.Ok, locked.Outcome);
        Assert.True(locked.View.ScreenLocked);

        agent.SeatChanged(Seat(Guid.NewGuid()));
        var playing = await handler.HandleAsync(Message(PipeProtocol.RecoveryUnlock, Code), Token);
        Assert.Equal(PipeOutcome.NotAllowed, playing.Outcome);
    }

    [Fact]
    public void A_code_goes_over_the_pipe_only_with_an_unlock_and_shows_in_no_text()
    {
        const string Secret = "not-a-real-code";
        var message = Message(PipeProtocol.RecoveryUnlock, Secret);

        Assert.True(message.IsWellFormedRequest());
        Assert.False((message with { Code = null }).IsWellFormedRequest());
        Assert.False((message with { Type = PipeProtocol.State }).IsWellFormedRequest());
        Assert.False((message with { Type = PipeProtocol.LockAgain }).IsWellFormedRequest());
        Assert.DoesNotContain(Secret, message.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(
            Secret,
            new PipeRequest(PipeProtocol.StaffUnlock) { Code = Secret }.ToString(),
            StringComparison.Ordinal);
    }

    [Fact]
    public async Task The_screen_takes_a_code_uncovers_and_covers_again()
    {
        var (_, handler) = Service();
        var name = NewName();
        await using var server = new PipeServer(new PipeServerOptions
        {
            PipeName = name,
            ServiceAccount = Me,
            ClientAccount = Me,
            CallerCheck = new AnyCaller(),
            Handler = handler.HandleAsync,
        });
        server.Start();
        var model = new ShellModel(
            new PipeClient(new PipeClientOptions { PipeName = name, ExpectedServiceAccount = Me }).RequestAsync,
            startedByService: true,
            _clock,
            lockOn: true);
        await model.PollAsync(Token);
        Assert.Equal(ShellScreen.Searching, model.Screen);
        Assert.True(model.Cover);
        Assert.True(model.ShowStaff);

        model.EnterCode();
        await model.UnlockAsync("wrong", recovery: true, Token);
        Assert.Equal("ErrorWrongCode", model.Error);
        Assert.True(model.Cover);
        await model.UnlockAsync(Code, recovery: true, Token);

        Assert.Equal(ShellScreen.StaffMode, model.Screen);
        Assert.False(model.Cover);
        Assert.False(model.EnteringCode);
        Assert.False(model.Busy);
        Assert.True(model.ShowLockAgain);
        await model.LockAgainAsync(Token);
        Assert.True(model.Cover);
        Assert.False(model.Busy);
    }

    [Fact]
    public async Task With_the_lock_off_staff_mode_can_be_left_too()
    {
        var view = new PipeView { Situation = ClientPhase.StaffMode, ScreenLocked = false, LockEnabled = false };
        var model = new ShellModel(
            (_, _, _) => Task.FromResult((ServiceLinkState.Connected, (PipeMessage?)new PipeMessage
            {
                V = 1,
                Type = PipeProtocol.Result,
                Id = Guid.NewGuid(),
                Outcome = PipeOutcome.Ok,
                View = view,
            })),
            startedByService: true,
            _clock);

        await model.PollAsync(Token);

        Assert.True(model.ShowLockAgain);
    }

    // ---- the lock switch and the trial release ----

    [Theory]
    [InlineData(StationLockMode.Lock_on, false, true)]
    [InlineData(StationLockMode.Lock_off, true, false)]
    [InlineData(StationLockMode.Follow_image, true, true)]
    [InlineData(StationLockMode.Follow_image, false, false)]
    public void A_seat_is_lock_on_lock_off_or_follows_the_image(StationLockMode mode, bool image, bool locked)
    {
        var machine = new ClientStateMachine(image, _clock);

        machine.Configure(Config(mode));
        machine.SeatState(Seat(null));

        Assert.Equal(locked, machine.Snapshot().ScreenLocked);
    }

    [Fact]
    public void A_trial_release_frees_a_locked_PC_after_its_minutes()
    {
        var machine = Trial(2);
        Assert.Equal(TimeSpan.FromMinutes(2), machine.Snapshot().TrialReleaseIn);
        Pass(machine, 119);
        Assert.True(machine.Snapshot().ScreenLocked);

        Pass(machine, 1);

        Assert.False(machine.Snapshot().ScreenLocked);
        Assert.Equal(TimeSpan.Zero, machine.Snapshot().TrialReleaseIn);
        // It stays free, also without the server.
        machine.Disconnected();
        _clock.Pass(3600);
        Assert.False(machine.Snapshot().ScreenLocked);
    }

    [Fact]
    public void A_trial_release_starts_again_after_a_session_and_when_it_is_changed()
    {
        var machine = Trial(2);
        _clock.Pass(120);
        Assert.False(machine.Snapshot().ScreenLocked);

        machine.SeatState(Seat(Guid.NewGuid()));
        Assert.Null(machine.Snapshot().TrialReleaseIn);
        machine.SeatState(Seat(null));
        Assert.True(machine.Snapshot().ScreenLocked);

        _clock.Pass(100);
        machine.Configure(Config(StationLockMode.Lock_on, trial: 3));
        Assert.Equal(TimeSpan.FromMinutes(3), machine.Snapshot().TrialReleaseIn);
        // Sent again on a reconnect: no new start.
        _clock.Pass(60);
        machine.Configure(Config(StationLockMode.Lock_on, trial: 3));
        Assert.Equal(TimeSpan.FromMinutes(2), machine.Snapshot().TrialReleaseIn);

        machine.Configure(Config(StationLockMode.Lock_on));
        Assert.Null(machine.Snapshot().TrialReleaseIn);
        Assert.True(machine.Snapshot().ScreenLocked);
    }

    [Fact]
    public async Task The_window_says_so_when_a_trial_release_freed_the_PC_and_stays_free()
    {
        var view = new PipeView
        {
            Situation = ClientPhase.Locked,
            ScreenLocked = false,
            LockEnabled = true,
            TrialReleaseSeconds = 0,
        };
        var up = true;
        var model = new ShellModel(
            (_, _, _) => Task.FromResult(up
                ? (ServiceLinkState.Connected, (PipeMessage?)new PipeMessage
                {
                    V = 1,
                    Type = PipeProtocol.Result,
                    Id = Guid.NewGuid(),
                    Outcome = PipeOutcome.Ok,
                    View = view,
                })
                : (ServiceLinkState.Unavailable, null)),
            startedByService: true,
            _clock,
            lockOn: true);
        await model.PollAsync(Token);
        Assert.Equal(0, model.TrialReleaseSeconds);
        Assert.False(model.Cover);

        up = false;
        for (var i = 0; i < 5; i++)
        {
            await model.PollAsync(Token);
        }

        Assert.False(model.Cover);
    }

    // ---- administrators ----

    [Theory]
    [InlineData(ClaimTypes.GroupSid, "S-1-5-32-544", true)]
    [InlineData(ClaimTypes.DenyOnlySid, "S-1-5-32-544", true)]
    [InlineData(ClaimTypes.GroupSid, "S-1-5-32-545", false)]
    public void An_administrator_is_one_also_when_UAC_limits_it(string type, string sid, bool administrator)
    {
        Assert.Equal(administrator, UiSettings.IsAdministrator([new Claim(type, sid)]));
    }

    [Fact]
    public async Task The_window_of_an_administrator_never_covers()
    {
        var model = new ShellModel(
            (_, _, _) => Task.FromResult((ServiceLinkState.Unavailable, (PipeMessage?)null)),
            startedByService: true,
            _clock,
            lockOn: true,
            neverCover: true);
        Assert.False(model.Cover);

        for (var i = 0; i < 5; i++)
        {
            await model.PollAsync(Token);
        }

        Assert.False(model.Cover);
    }

    // ---- windows left over, a second service and a hung window ----

    [Fact]
    public void A_stop_on_purpose_ends_left_over_windows_in_guest_sessions_though_no_window_was_heard()
    {
        var system = new FakeSystem { Signed = [new(1, Guest, false), new(2, Other, false)] };
        var left = new FakeProcess(900);
        var elsewhere = new FakeProcess(901);
        system.Others[1] = [left];
        system.Others[2] = [elsewhere];
        var supervisor = Supervisor(system);
        supervisor.Tick();

        supervisor.Stop();

        Assert.True(left.HasExited);
        Assert.True(system.Started[0].HasExited);
        Assert.False(elsewhere.HasExited);
    }

    [Fact]
    public void Left_over_windows_wait_until_it_is_known_how_the_lock_stands()
    {
        var agent = new ClientAgent(
            new ClientStateMachine(false, _clock), (_, _) => Task.CompletedTask, NullLogger.Instance, _clock);
        var system = new FakeSystem { Signed = [new(1, Guest, false)] };
        var left = new FakeProcess(900);
        system.Others[1] = [left];
        var supervisor = new WindowSupervisor(
            system, Guest, Program, _ => system.Started[^1].Id, _clock, NullLogger.Instance,
            () => agent.LockEnabled, () => agent.LockKnown);
        using var pipe = new NamedPipeServerStream(NewName());
        supervisor.Tick();
        Assert.Null(supervisor.Check(pipe, system.Nonce));
        supervisor.Tick();
        Assert.False(left.HasExited);

        agent.Configured(Config(StationLockMode.Follow_image));
        supervisor.Tick();

        Assert.True(left.HasExited);
    }

    [Fact]
    public void With_the_lock_on_in_the_image_it_is_known_from_the_start()
    {
        Assert.True(new ClientStateMachine(true, _clock).LockKnown);
        Assert.False(new ClientStateMachine(false, _clock).LockKnown);
    }

    [Fact]
    public async Task A_second_copy_of_the_service_that_cannot_get_the_pipe_starts_no_window()
    {
        var settings = new ServiceSettings(
            new PipeServerOptions { PipeName = NewName(), ServiceAccount = Me, ClientAccount = Me },
            null,
            TimeSpan.FromSeconds(30));
        var (_, handler) = Service();
        var first = new PipeServer(settings.Pipe);
        first.Start();
        var system = new FakeSystem { Signed = [new(1, Guest, false)] };
        var supervisor = Supervisor(system);
        using var windows = new WindowSupervisionService(supervisor, NullLogger.Instance, new StopRequest());
        using var host = new PipeHostService(settings, windows, handler, NullLogger<PipeHostService>.Instance);

        await host.StartAsync(Token);
        supervisor.Tick();
        Assert.Empty(system.Started);

        // Once the other is gone, this one takes over.
        await first.DisposeAsync();
        var until = DateTime.UtcNow.AddSeconds(20);
        while (system.Started.Count == 0 && DateTime.UtcNow < until)
        {
            await Task.Delay(100, Token);
            supervisor.Tick();
        }
        Assert.Single(system.Started);
        await host.StopAsync(Token);
    }

    [Fact]
    public void A_window_that_never_asks_is_replaced()
    {
        var system = new FakeSystem { Signed = [new(1, Guest, false)] };
        var supervisor = Supervisor(system);
        supervisor.Tick();
        Run(supervisor, (int)WindowSupervisor.FirstRequestLimit.TotalSeconds - 1);
        Assert.False(system.Started[0].HasExited);

        Run(supervisor, 5);

        Assert.True(system.Started[0].HasExited);
        Assert.Equal(2, system.Started.Count);
    }

    [Fact]
    public void While_the_pipe_is_not_held_no_window_is_called_hung()
    {
        var system = new FakeSystem { Signed = [new(1, Guest, false)] };
        var supervisor = Supervisor(system);
        supervisor.Tick();

        supervisor.Pipe = PipeClaim.OtherService;
        Run(supervisor, 600);
        supervisor.Pipe = PipeClaim.Held;
        Run(supervisor, 10);

        Assert.Single(system.Started);
        Assert.False(system.Started[0].HasExited);
    }

    // ---- fixes after review ----

    [Fact]
    public void Enter_presses_no_button_where_a_code_is_typed()
    {
        var folder = new DirectoryInfo(AppContext.BaseDirectory);
        while (folder is not null && !File.Exists(Path.Combine(folder.FullName, "CLAUDE.md")))
        {
            folder = folder.Parent;
        }
        var window = System.Xml.Linq.XDocument.Load(Path.Combine(
            folder!.FullName, "apps", "client-shell", "src", "ClientShell.UI", "MainWindow.xaml"));
        var panel = window.Descendants().Single(e => e.Attributes().Any(a => a.Value == "CodePanel"));

        Assert.All(panel.Descendants(), e => Assert.Null(e.Attribute("IsDefault")));
    }

    [Theory]
    [InlineData("1234567")]
    [InlineData("recovery")]
    public async Task A_staff_code_that_cannot_be_one_is_not_sent(string typed)
    {
        var (agent, handler) = Service();
        Online(agent);
        var code = typed == "recovery" ? Code.ToLowerInvariant() : typed;

        var reply = await handler.HandleAsync(Message(PipeProtocol.StaffUnlock, code), Token);

        Assert.Equal(PipeOutcome.WrongCode, reply.Outcome);
        Assert.True(reply.View.ScreenLocked);
        Assert.Empty(_posts);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_staff_lock_or_session_that_comes_while_the_code_is_checked_wins(bool staffLock)
    {
        var agent = new ClientAgent(
            new ClientStateMachine(true, _clock), (_, _) => Task.CompletedTask, NullLogger.Instance, _clock);
        Online(agent);
        var answer = new TaskCompletionSource();
        var handler = new PipeCommandHandler(new ClientRuntime(agent, (_, _, _) => answer.Task));
        var asked = handler.HandleAsync(Message(PipeProtocol.StaffUnlock, FakeStaffCode), Token);

        agent.SeatChanged(staffLock ? Seat(null, staffLocked: true) : Seat(Guid.NewGuid()));
        answer.SetResult();
        var reply = await asked;

        Assert.Equal(PipeOutcome.NotAllowed, reply.Outcome);
        Assert.NotEqual(ClientPhase.StaffMode, reply.View.Situation);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void The_same_staff_lock_reported_after_a_reconnect_does_not_close_staff_mode(bool refused)
    {
        var machine = new ClientStateMachine(true, _clock);
        machine.SeatState(Seat(null, staffLocked: true));
        if (refused)
        {
            machine.Refuse(RefusalReason.Blocked);
        }
        else
        {
            machine.Disconnected();
            _clock.Pass(3600);
        }
        machine.EnterStaffMode();

        machine.SeatState(Seat(null, staffLocked: true));
        Assert.Equal(ClientPhase.StaffMode, machine.Snapshot().Situation);

        machine.SeatState(Seat(null));
        machine.SeatState(Seat(null, staffLocked: true));
        Assert.Equal(ClientPhase.StaffLocked, machine.Snapshot().Situation);
    }

    [Fact]
    public async Task While_a_stranger_has_the_pipe_windows_are_started_and_none_is_called_hung()
    {
        var name = NewName();
        // Owned by this account, which is neither LocalSystem nor, here, the account of the service.
        await using var squatter = new NamedPipeServerStream(name);
        var settings = new ServiceSettings(
            new PipeServerOptions
            {
                PipeName = name,
                ServiceAccount = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                ClientAccount = Guest,
            },
            null,
            TimeSpan.FromSeconds(30));
        var system = new FakeSystem { Signed = [new(1, Guest, false)] };
        var supervisor = Supervisor(system);
        using var windows = new WindowSupervisionService(supervisor, NullLogger.Instance, new StopRequest());
        var (_, handler) = Service();
        var errors = new Errors();
        using var host = new PipeHostService(settings, windows, handler, errors);

        await host.StartAsync(Token);
        var until = DateTime.UtcNow.AddSeconds(20);
        while ((system.Started.Count == 0 || errors.Count == 0) && DateTime.UtcNow < until)
        {
            await Task.Delay(50, Token);
            supervisor.Tick();
        }
        Run(supervisor, 600);

        Assert.Single(system.Started);
        Assert.False(system.Started[0].HasExited);
        Assert.Equal(1, errors.Count);
        await host.StopAsync(Token);
    }

    [Fact]
    public async Task The_owner_of_a_pipe_is_read_though_it_drops_strangers_at_once()
    {
        var name = NewName();
        await using var server = new PipeServer(new PipeServerOptions
        {
            PipeName = name,
            ServiceAccount = Me,
            ClientAccount = Me,
            CallerCheck = new DropsAll(),
        });
        server.Start();

        for (var i = 0; i < 50; i++)
        {
            Assert.Equal(Me, PipeOwner.Read(name));
        }
        Assert.Null(PipeOwner.Read(NewName()));
    }

    // The only instance is taken for longer than one try waits, as on a loaded machine.
    [Fact]
    public async Task The_owner_of_a_pipe_is_read_though_it_stays_busy_for_more_than_one_try()
    {
        var name = NewName();
        await using var server = new NamedPipeServerStream(
            name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        using var holder = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        var accepted = server.WaitForConnectionAsync(Token);
        await holder.ConnectAsync(Token);
        await accepted;

        // Its own thread, and a blocking wait here: a busy thread pool must not stretch or skip the 400 ms,
        // which is two tries' worth and leaves most of the ten.
        using var started = new ManualResetEventSlim();
        var read = Task.Factory.StartNew(
            () =>
            {
                started.Set();
                return PipeOwner.Read(name);
            },
            Token,
            TaskCreationOptions.LongRunning,
            TaskScheduler.Default);
        started.Wait(Token);
        Thread.Sleep(400);
        holder.Dispose();
        server.Disconnect();
        _ = server.WaitForConnectionAsync(Token);

        Assert.NotNull(await read);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void A_stop_ends_left_over_windows_only_if_the_pipe_was_ever_held(bool held)
    {
        var system = new FakeSystem { Signed = [new(1, Guest, false)] };
        var left = new FakeProcess(900);
        system.Others[1] = [left];
        var supervisor = Supervisor(system);
        supervisor.Pipe = PipeClaim.Pending;
        if (held)
        {
            supervisor.Pipe = PipeClaim.Held;
        }
        supervisor.Pipe = PipeClaim.OtherService;

        supervisor.Stop();

        Assert.Equal(held, left.HasExited);
    }

    [Fact]
    public void Under_a_strangers_pipe_a_window_without_the_lock_is_replaced_once_the_lock_is_on()
    {
        var agent = new ClientAgent(
            new ClientStateMachine(false, _clock), (_, _) => Task.CompletedTask, NullLogger.Instance, _clock);
        var system = new FakeSystem { Signed = [new(1, Guest, false)] };
        var supervisor = new WindowSupervisor(
            system, Guest, Program, _ => null, _clock, NullLogger.Instance, () => agent.LockEnabled);
        supervisor.Pipe = PipeClaim.Stranger;
        supervisor.Tick();
        Run(supervisor, 10);
        Assert.Equal(["0"], system.Locks);

        agent.Configured(Config(StationLockMode.Lock_on));
        Run(supervisor, 10);

        Assert.Equal(["0", "1"], system.Locks);
        Assert.True(system.Started[0].HasExited);
        Assert.False(system.Started[1].HasExited);
    }

    [Fact]
    public void A_stop_under_a_strangers_pipe_ends_left_over_windows_though_the_pipe_was_never_held()
    {
        var system = new FakeSystem { Signed = [new(1, Guest, false)] };
        var left = new FakeProcess(900);
        system.Others[1] = [left];
        var supervisor = Supervisor(system);
        supervisor.Pipe = PipeClaim.Pending;
        supervisor.Pipe = PipeClaim.Stranger;

        supervisor.Stop();

        Assert.True(left.HasExited);
    }

    private sealed class DropsAll : IPipeCallerCheck
    {
        public PipeRefusal? CheckConnection(NamedPipeServerStream pipe) => PipeRefusal.NotTheWindow;

        public PipeRefusal? Check(NamedPipeServerStream pipe, string? nonce) => PipeRefusal.NotTheWindow;
    }

    private sealed class Errors : ILogger<PipeHostService>
    {
        private int _count;

        public int Count => Volatile.Read(ref _count);

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            if (logLevel == LogLevel.Error)
            {
                Interlocked.Increment(ref _count);
            }
        }
    }

    private WindowSupervisor Supervisor(FakeSystem system) =>
        new(system, Guest, Program, _ => null, _clock, NullLogger.Instance);

    private void Run(WindowSupervisor supervisor, int seconds)
    {
        for (var i = 0; i < seconds; i++)
        {
            _clock.Pass(1);
            supervisor.Tick();
        }
    }

    private (ClientAgent Agent, PipeCommandHandler Handler) Service(bool withRecovery = true)
    {
        var agent = new ClientAgent(
            new ClientStateMachine(true, _clock), (_, _) => Task.CompletedTask, NullLogger.Instance, _clock);
        var runtime = new ClientRuntime(
            agent,
            (path, body, _) =>
            {
                _posts.Add((path, body));
                return _refuse is null ? Task.CompletedTask : Task.FromException(_refuse);
            },
            new RecoveryCodeCheck(withRecovery ? RecoveryCodeHash.Parse(Hash) : null, _clock));
        return (agent, new PipeCommandHandler(runtime));
    }

    private static PipeMessage Message(string type, string? code = null) =>
        new() { V = PipeProtocol.Version, Type = type, Id = Guid.NewGuid(), Code = code };

    private ClientStateMachine Trial(int minutes)
    {
        var machine = new ClientStateMachine(false, _clock);
        machine.Configure(Config(StationLockMode.Lock_on, minutes));
        machine.SeatState(Seat(null));
        return machine;
    }

    // With the heartbeats of a server that is there.
    private void Pass(ClientStateMachine machine, int seconds)
    {
        for (var i = 0; i < seconds; i++)
        {
            _clock.Pass(1);
            machine.ServerContact();
        }
    }

    private static void Online(ClientAgent agent)
    {
        agent.Connected();
        agent.Configured(Config(StationLockMode.Lock_on));
        agent.SeatChanged(Seat(null));
    }

    private static HostConfigData Config(StationLockMode mode, int? trial = null) => new()
    {
        StationId = Guid.NewGuid(),
        StationNumber = 1,
        StationName = "PC 1",
        LockMode = mode,
        TrialReleaseMinutes = trial,
        GuestSignInEnabled = true,
        OfflineTimeoutSeconds = 180,
    };

    private static HostSeatStateData Seat(Guid? session, bool staffLocked = false) => new()
    {
        ServerTime = DateTimeOffset.UnixEpoch.AddSeconds(5),
        Session = session is { } id
            ? new SeatSession
            {
                SessionId = id,
                CustomerKind = CustomerKind.Member,
                DisplayName = "Juan",
                StartedAt = DateTimeOffset.UnixEpoch,
            }
            : null,
        StaffLocked = staffLocked,
        Maintenance = false,
    };

    private sealed class Clock : TimeProvider
    {
        private long _ticks;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => _ticks;

        public void Pass(double seconds) => _ticks += (long)(seconds * TimeSpan.TicksPerSecond);
    }

    private sealed class AnyCaller : IPipeCallerCheck
    {
        public PipeRefusal? CheckConnection(NamedPipeServerStream pipe) => null;

        public PipeRefusal? Check(NamedPipeServerStream pipe, string? nonce) => null;
    }

    private sealed class FakeProcess(int id) : IWindowProcess
    {
        public int Id => id;

        public bool HasExited { get; private set; }

        public void Kill() => HasExited = true;

        public void Dispose()
        {
        }
    }

    private sealed class FakeSystem : ISessionSystem
    {
        public IReadOnlyList<GuestSession> Signed { get; init; } = [];

        public Dictionary<int, List<FakeProcess>> Others { get; } = [];

        public List<FakeProcess> Started { get; } = [];

        public string? Nonce { get; private set; }

        public List<string> Locks { get; } = [];

        public IReadOnlyList<GuestSession> Sessions() => Signed;

        public IWindowProcess Start(int sessionId, SecurityIdentifier account, LaunchSpec spec)
        {
            Nonce = spec.Variables[ChildEnvironment.NonceVariable];
            Locks.Add(spec.Variables[ChildEnvironment.LockVariable]);
            var process = new FakeProcess(100 + Started.Count);
            Started.Add(process);
            return process;
        }

        public IReadOnlyList<IWindowProcess> Running(int sessionId, string program) =>
            Others.TryGetValue(sessionId, out var running) ? [.. running] : [];
    }
}
