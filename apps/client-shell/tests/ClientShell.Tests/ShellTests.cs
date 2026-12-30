// P2-19: the sign-in screens, the commands behind them, and what the window drops when it loses the
// service. No window is shown and nothing covers a screen: the window's behaviour is in ShellModel.
using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Windows;
using ClientShell.Core;
using ClientShell.Ipc;
using ClientShell.Service;
using ClientShell.UI;
using Club.Contracts;
using Club.WindowsShared;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClientShell.Tests;

public class ShellTests
{
    private const string FakePassword = "not-a-real-password-1";
    private const string FakeNewPassword = "not-a-real-password-2";

    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;

    private readonly Clock _clock = new();
    private readonly List<(string Path, object? Body)> _posts = [];
    private Exception? _refuse;

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static string NewName() => "club-shell-" + Guid.NewGuid().ToString("N");

    private (ClientRuntime Runtime, PipeCommandHandler Handler) Service(bool locked = true)
    {
        var agent = new ClientAgent(
            new ClientStateMachine(locked, _clock), (_, _) => Task.CompletedTask, NullLogger.Instance, _clock);
        var runtime = new ClientRuntime(agent, (path, body, _) =>
        {
            _posts.Add((path, body));
            return _refuse is null ? Task.CompletedTask : Task.FromException(_refuse);
        });
        return (runtime, new PipeCommandHandler(runtime));
    }

    private static HostConfigData Config(StationLockMode mode = StationLockMode.Lock_on, bool guest = true) => new()
    {
        StationId = Guid.NewGuid(),
        StationNumber = 1,
        StationName = "PC 1",
        LockMode = mode,
        GuestSignInEnabled = guest,
        OfflineTimeoutSeconds = 180,
    };

    private static HostSeatStateData Seat(Guid? session, bool staffLocked = false) => new()
    {
        ServerTime = DateTimeOffset.UnixEpoch.AddSeconds(3723),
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

    private static void Online(ClientAgent agent, Guid? session = null, bool guest = true)
    {
        agent.Connected();
        agent.Configured(Config(guest: guest));
        agent.SeatChanged(Seat(session));
    }

    private static PipeMessage Message(string type, Guid? session = null) => new()
    {
        V = 1,
        Type = type,
        Id = Guid.NewGuid(),
        Username = type is "sign-in" or "change-password" ? "juan" : null,
        Password = type is "sign-in" or "change-password" ? FakePassword : null,
        NewPassword = type == "change-password" ? FakeNewPassword : null,
        SessionId = session,
    };

    // ---- the commands ----

    [Theory]
    [InlineData("sign-in", "client/login")]
    [InlineData("change-password", "client/change-password")]
    [InlineData("guest", "client/guest")]
    public async Task A_sign_in_is_passed_to_the_server_and_signs_nobody_in_by_itself(string type, string path)
    {
        var (runtime, handler) = Service();
        Online(runtime.Agent);

        var reply = await handler.HandleAsync(Message(type), Token);

        Assert.Equal(PipeOutcome.Ok, reply.Outcome);
        Assert.Equal(path, Assert.Single(_posts).Path);
        // Who is signed in comes only from the server's seat state.
        Assert.Null(reply.View.SessionId);
        Assert.Equal(ClientPhase.Locked, reply.View.Situation);
    }

    [Theory]
    [InlineData(401, "invalid_credentials", null, PipeOutcome.WrongCredentials)]
    [InlineData(403, "password_change_required", null, PipeOutcome.PasswordChangeRequired)]
    [InlineData(400, "validation_failed", "password_too_weak", PipeOutcome.PasswordTooWeak)]
    [InlineData(400, "validation_failed", "password_unchanged", PipeOutcome.PasswordUnchanged)]
    [InlineData(429, "rate_limited", null, PipeOutcome.TooManyAttempts)]
    [InlineData(409, "station_in_use", null, PipeOutcome.StationInUse)]
    [InlineData(409, "station_unavailable", null, PipeOutcome.StationUnavailable)]
    [InlineData(409, "member_in_use", null, PipeOutcome.MemberInUse)]
    [InlineData(409, "guest_sign_in_off", null, PipeOutcome.GuestSignInOff)]
    [InlineData(409, "station_offline", null, PipeOutcome.Offline)]
    [InlineData(409, "duplicate_device", null, PipeOutcome.AskStaff)]
    [InlineData(500, "something_new", null, PipeOutcome.Failed)]
    public async Task A_refusal_of_the_server_is_told_to_the_window(
        int status, string code, string? field, PipeOutcome expected)
    {
        var (runtime, handler) = Service();
        Online(runtime.Agent);
        _refuse = new ServerRefusedException(status, code) { FieldCodes = field is null ? [] : [field] };

        Assert.Equal(expected, (await handler.HandleAsync(Message("sign-in"), Token)).Outcome);
    }

    [Fact]
    public async Task No_server_is_told_as_offline()
    {
        var (runtime, handler) = Service();
        Online(runtime.Agent);
        _refuse = new HttpRequestException("made up");

        Assert.Equal(PipeOutcome.Offline, (await handler.HandleAsync(Message("sign-in"), Token)).Outcome);
    }

    [Fact]
    public async Task Nothing_is_sent_when_the_screen_does_not_offer_it()
    {
        var (runtime, handler) = Service();
        async Task<PipeOutcome> Ask(string type) => (await handler.HandleAsync(Message(type), Token)).Outcome;

        Assert.Equal(PipeOutcome.NotAllowed, await Ask("sign-in")); // No server yet.
        Online(runtime.Agent, Guid.NewGuid());
        Assert.Equal(PipeOutcome.NotAllowed, await Ask("sign-in")); // Somebody is signed in.
        Assert.Equal(PipeOutcome.NotAllowed, await Ask("guest"));
        runtime.Agent.SeatChanged(Seat(null, staffLocked: true));
        Assert.Equal(PipeOutcome.NotAllowed, await Ask("sign-in"));
        Online(runtime.Agent, guest: false);
        Assert.Equal(PipeOutcome.GuestSignInOff, await Ask("guest"));

        Assert.Empty(_posts);
    }

    [Fact]
    public async Task A_second_sign_in_while_one_is_under_way_is_not_a_second_attempt()
    {
        var answer = new TaskCompletionSource();
        var calls = 0;
        var agent = new ClientAgent(
            new ClientStateMachine(true, _clock), (_, _) => Task.CompletedTask, NullLogger.Instance, _clock);
        var handler = new PipeCommandHandler(new ClientRuntime(agent, (_, _, _) =>
        {
            calls++;
            return answer.Task;
        }));
        Online(agent);

        var first = handler.HandleAsync(Message("sign-in"), Token);
        var second = await handler.HandleAsync(Message("sign-in"), Token);
        answer.SetResult();

        Assert.Equal(PipeOutcome.Busy, second.Outcome);
        Assert.Equal(PipeOutcome.Ok, (await first).Outcome);
        Assert.Equal(1, calls);
    }

    [Fact]
    public async Task Only_the_running_session_can_be_signed_out()
    {
        var (runtime, handler) = Service();
        var session = Guid.NewGuid();
        Online(runtime.Agent, session);

        var other = await handler.HandleAsync(Message("sign-out", Guid.NewGuid()), Token);
        runtime.Agent.SeatChanged(Seat(session, staffLocked: true));
        var locked = await handler.HandleAsync(Message("sign-out", session), Token);
        runtime.Agent.SeatChanged(Seat(session));
        var taken = await handler.HandleAsync(Message("sign-out", session), Token);

        Assert.Equal(PipeOutcome.NotAllowed, other.Outcome);
        Assert.Equal(PipeOutcome.NotAllowed, locked.Outcome);
        Assert.Equal(PipeOutcome.Ok, taken.Outcome);
        Assert.Null(taken.View.SessionId);
    }

    [Fact]
    public void A_message_is_for_whoever_was_at_the_PC_when_it_came()
    {
        var (runtime, _) = Service();
        Online(runtime.Agent, Guid.NewGuid());
        runtime.Agent.CommandReceived(new HostCommandData
        {
            CommandId = Guid.NewGuid(),
            Command = HostCommandType.Message,
            Message = "Closing soon",
            ExpiresInSeconds = 30,
        });
        Assert.Equal("Closing soon", runtime.Agent.View().Message);

        runtime.Agent.SeatChanged(Seat(null));
        Assert.Null(runtime.Agent.View().Message);
        runtime.Agent.SeatChanged(Seat(Guid.NewGuid()));
        Assert.Null(runtime.Agent.View().Message);
    }

    // The sign-out memory and the boot id must live equally long (ADR 0024). The boot id is one per
    // process, so there is one state machine, made in one place, held by a singleton.
    [Fact]
    public void The_memory_of_sign_outs_is_made_once_in_the_life_of_the_service()
    {
        var sources = Directory
            .EnumerateFiles(Path.Combine(Root(), "apps", "client-shell", "src"), "*.cs", SearchOption.AllDirectories)
            .Where(file => !file.Contains($"{Path.DirectorySeparatorChar}obj{Path.DirectorySeparatorChar}"))
            .Select(file => (Name: Path.GetFileName(file), Text: File.ReadAllText(file)))
            .ToList();
        List<string> Uses(string pattern) =>
            [.. sources.SelectMany(s => Regex.Matches(s.Text, pattern).Select(_ => s.Name))];

        Assert.Equal(["ClientRuntime.cs"], Uses(@"new ClientStateMachine\("));
        Assert.Empty(Uses(@"new ClientRuntime\("));
        Assert.Equal(["Program.cs"], Uses(@"AddSingleton<ClientRuntime>\(\)"));
        Assert.Empty(Uses(@"Add(Transient|Scoped)<ClientRuntime>"));
    }

    private static string Root()
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (!File.Exists(Path.Combine(root!.FullName, "global.json")))
        {
            root = root.Parent;
        }
        return root.FullName;
    }

    // ---- the pipe ----

    private sealed class Check(PipeRefusal? refusal) : IPipeCallerCheck
    {
        public PipeRefusal? CheckConnection(NamedPipeServerStream pipe) => null;

        PipeRefusal? IPipeCallerCheck.Check(NamedPipeServerStream pipe, string? nonce) => refusal;
    }

    private static PipeServer Serve(
        string name,
        IPipeCallerCheck? check,
        PipeCommandHandler handler,
        ConcurrentQueue<PipeRefusal>? refusals = null)
    {
        var server = new PipeServer(
            new PipeServerOptions
            {
                PipeName = name,
                ServiceAccount = Me,
                ClientAccount = Me,
                CallerCheck = check,
                Handler = handler.HandleAsync,
            },
            reason => refusals?.Enqueue(reason));
        server.Start();
        return server;
    }

    private static PipeClient Client(string name, string? nonce = null) =>
        new(new PipeClientOptions { PipeName = name, ExpectedServiceAccount = Me, Nonce = nonce });

    [Theory]
    [InlineData("state")]
    [InlineData("sign-in")]
    [InlineData("change-password")]
    [InlineData("guest")]
    [InlineData("sign-out")]
    public async Task Every_new_command_needs_the_caller_check(string type)
    {
        var (runtime, handler) = Service();
        Online(runtime.Agent, type == "sign-out" ? Guid.NewGuid() : null);
        var request = new PipeRequest(type)
        {
            Username = type is "sign-in" or "change-password" ? "juan" : null,
            Password = type is "sign-in" or "change-password" ? FakePassword : null,
            NewPassword = type == "change-password" ? FakeNewPassword : null,
            SessionId = type == "sign-out" ? runtime.Agent.View().SessionId : null,
        };

        foreach (var check in new IPipeCallerCheck?[] { null, new Check(PipeRefusal.BadNonce) })
        {
            var name = NewName();
            await using var server = Serve(name, check, handler);
            var (state, answer) = await Client(name).RequestAsync(request, TimeSpan.FromSeconds(10), Token);
            Assert.Equal(ServiceLinkState.Rejected, state);
            Assert.Null(answer);
        }
        Assert.Empty(_posts);
        Assert.Equal(type == "sign-out", runtime.Agent.View().SessionId is not null);

        var allowed = NewName();
        await using var open = Serve(allowed, new Check(null), handler);
        var (connected, result) = await Client(allowed).RequestAsync(request, TimeSpan.FromSeconds(10), Token);
        Assert.Equal(ServiceLinkState.Connected, connected);
        Assert.Equal(PipeOutcome.Ok, result!.Outcome);
    }

    [Theory]
    [InlineData("ping")]
    [InlineData("state")]
    [InlineData("guest")]
    [InlineData("sign-out")]
    public async Task A_request_with_a_field_it_has_no_use_for_is_dropped(string type)
    {
        var (runtime, handler) = Service();
        var refusals = new ConcurrentQueue<PipeRefusal>();
        var name = NewName();
        await using var server = Serve(name, new Check(null), handler, refusals);

        var (state, _) = await Client(name).RequestAsync(
            new PipeRequest(type) { Password = FakePassword }, TimeSpan.FromSeconds(10), Token);

        Assert.Equal(ServiceLinkState.Rejected, state);
        Assert.Equal([PipeRefusal.Malformed], refusals);
    }

    [Fact]
    public async Task The_longest_answer_fits_in_one_message()
    {
        var (runtime, handler) = Service();
        Online(runtime.Agent, Guid.NewGuid());
        var seat = Seat(Guid.NewGuid());
        runtime.Agent.SeatChanged(new HostSeatStateData
        {
            ServerTime = seat.ServerTime,
            Session = new SeatSession
            {
                SessionId = Guid.NewGuid(),
                CustomerKind = CustomerKind.Member,
                DisplayName = new string('ñ', 100),
                StartedAt = DateTimeOffset.UnixEpoch,
            },
            StaffLocked = false,
            Maintenance = false,
        });
        runtime.Agent.NoteMacAddress("aa:bb:cc:dd:ee:ff");
        runtime.Agent.CommandReceived(new HostCommandData
        {
            CommandId = Guid.NewGuid(),
            Command = HostCommandType.Message,
            Message = new string('ñ', 400),
            ExpiresInSeconds = 30,
        });
        var name = NewName();
        await using var server = Serve(name, new Check(null), handler);

        var (state, answer) = await Client(name).RequestAsync(
            new PipeRequest("state"), TimeSpan.FromSeconds(10), Token);

        Assert.Equal(ServiceLinkState.Connected, state);
        Assert.Equal(300, answer!.View!.Message!.Length);
    }

    [Fact]
    public void No_text_of_a_request_or_message_shows_a_password()
    {
        var request = new PipeRequest("change-password") { Password = FakePassword, NewPassword = FakeNewPassword };

        Assert.DoesNotContain("not-a-real", request.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain("not-a-real", Message("change-password").ToString(), StringComparison.Ordinal);
    }

    // Criterion: the service ends while somebody is signed in.
    [Fact]
    public async Task When_the_service_ends_the_window_shows_no_user_until_a_new_state_comes()
    {
        var (runtime, handler) = Service();
        Online(runtime.Agent, Guid.NewGuid());
        var name = NewName();
        var model = new ShellModel(Client(name).RequestAsync, startedByService: true, _clock);
        await using (Serve(name, new Check(null), handler))
        {
            await model.PollAsync(Token);
            Assert.Equal(ShellScreen.Session, model.Screen);
            Assert.Equal("Juan", model.DisplayName);
            Assert.Equal("1:02:03", model.TimeUsed);
        }

        await model.PollAsync(Token);
        AssertNoUser(model, ShellScreen.NoService);

        // The new service does not know the old window. It stays: the service is what ends it.
        var (next, nextHandler) = Service();
        Online(next.Agent);
        await using (Serve(name, new Check(PipeRefusal.BadNonce), nextHandler))
        {
            for (var second = 0; second < 60; second++)
            {
                await model.PollAsync(Token);
                AssertNoUser(model, ShellScreen.NoService);
                _clock.Pass(1);
            }
        }
        Assert.True(model.Cover);

        next.Agent.Contact(); // A minute passed; the server is heard again.

        // Its own window shows the sign-in screen.
        await using (Serve(name, new Check(null), nextHandler))
        {
            var fresh = new ShellModel(Client(name).RequestAsync, startedByService: true, _clock);
            await fresh.PollAsync(Token);
            AssertNoUser(fresh, ShellScreen.SignIn);
        }
    }

    private static void AssertNoUser(ShellModel model, ShellScreen screen)
    {
        Assert.Equal(screen, model.Screen);
        Assert.Null(model.DisplayName);
        Assert.Null(model.TimeUsed);
        Assert.Null(model.Message);
    }

    // ---- the window ----

    private sealed class FakeService
    {
        public List<PipeRequest> Requests { get; } = [];

        public ServiceLinkState Link { get; set; } = ServiceLinkState.Connected;

        public PipeOutcome Outcome { get; set; } = PipeOutcome.Ok;

        public PipeView View { get; set; } = SignIn();

        public TaskCompletionSource? Hold { get; set; }

        public async Task<(ServiceLinkState State, PipeMessage? Answer)> Send(
            PipeRequest request, TimeSpan timeout, CancellationToken cancellationToken)
        {
            Requests.Add(request);
            var (link, view, outcome) = (Link, View, Outcome);
            if (Hold is { } hold)
            {
                Hold = null;
                await hold.Task;
            }
            return link == ServiceLinkState.Connected
                ? (link, new PipeMessage { V = 1, Type = "result", Id = Guid.NewGuid(), Outcome = outcome, View = view })
                : (link, null);
        }
    }

    private static PipeView SignIn(bool locked = true) => new()
    {
        Situation = ClientPhase.Locked,
        ScreenLocked = locked,
        LockEnabled = locked,
        GuestSignIn = true,
    };

    private static PipeView Signed(bool locked = true) => new()
    {
        Situation = ClientPhase.SignedIn,
        ScreenLocked = false,
        LockEnabled = locked,
        SessionId = Guid.Parse("11111111-1111-1111-1111-111111111111"),
        DisplayName = "Juan",
        ElapsedSeconds = 59,
    };

    private async Task<(ShellModel Model, FakeService Service)> Window(PipeView view, bool started = true)
    {
        var service = new FakeService { View = view };
        var model = new ShellModel(service.Send, started, _clock);
        await model.PollAsync(Token);
        return (model, service);
    }

    [Fact]
    public async Task With_the_lock_off_the_screens_are_in_an_ordinary_window()
    {
        var (model, service) = await Window(SignIn(locked: false));
        Assert.Equal(ShellScreen.SignIn, model.Screen);
        Assert.False(model.Cover);

        service.Link = ServiceLinkState.Unavailable;
        for (var i = 0; i < 10; i++)
        {
            await model.PollAsync(Token);
        }
        Assert.False(model.Cover);
    }

    [Theory]
    [InlineData(ClientPhase.SearchingForServer, ShellScreen.Searching)]
    [InlineData(ClientPhase.Refused, ShellScreen.Refused)]
    [InlineData(ClientPhase.Locked, ShellScreen.SignIn)]
    [InlineData(ClientPhase.StaffLocked, ShellScreen.StaffLocked)]
    [InlineData(ClientPhase.Maintenance, ShellScreen.Maintenance)]
    [InlineData(ClientPhase.OfflineGrace, ShellScreen.Session)]
    internal async Task The_screen_follows_the_state_of_the_service(ClientPhase situation, ShellScreen screen)
    {
        var (model, _) = await Window(SignIn() with { Situation = situation, MacAddress = "aa:bb:cc:dd:ee:ff" });

        Assert.Equal(screen, model.Screen);
        Assert.True(model.Cover);
        Assert.Equal(screen == ShellScreen.Refused ? "aa:bb:cc:dd:ee:ff" : null, model.MacAddress);
        Assert.Equal(screen == ShellScreen.SignIn, model.ShowGuest);
    }

    [Fact]
    public async Task The_guest_button_is_hidden_when_guests_are_turned_off()
    {
        var (model, service) = await Window(SignIn() with { GuestSignIn = false });

        Assert.False(model.ShowGuest);
        await model.GuestAsync(Token);
        Assert.DoesNotContain(service.Requests, r => r.Type == "guest");
    }

    [Fact]
    public async Task A_PC_with_the_lock_on_is_covered_again_when_the_service_stays_lost()
    {
        var (model, service) = await Window(Signed());
        service.Link = ServiceLinkState.Unavailable;

        await model.PollAsync(Token);
        AssertNoUser(model, ShellScreen.NoService); // At once.
        Assert.False(model.Cover);
        await model.PollAsync(Token);
        await model.PollAsync(Token);
        Assert.True(model.Cover);

        // With no service at all the window stays: a crash unlocks nothing.
        _clock.Pass(600);
        await model.PollAsync(Token);
        Assert.True(model.Cover);
    }

    [Theory]
    [InlineData(ServiceLinkState.Rejected)]
    [InlineData(ServiceLinkState.Unavailable)]
    [InlineData(ServiceLinkState.Untrusted)]
    [InlineData(ServiceLinkState.BadAnswer)]
    public async Task A_window_turned_away_for_minutes_stays_covering(ServiceLinkState link)
    {
        var (model, service) = await Window(SignIn());
        service.Link = link;

        for (var second = 0; second < 600; second++)
        {
            await model.PollAsync(Token);
            Assert.True(model.Cover);
            _clock.Pass(1);
        }
    }

    [Fact]
    public void The_window_has_no_way_to_close_itself()
    {
        var folder = Path.Combine(Root(), "apps", "client-shell", "src", "ClientShell.UI");

        Assert.All(
            new[] { "ShellModel.cs", "MainWindow.xaml.cs", "ScreenCover.cs" },
            file => Assert.DoesNotMatch(
                @"(?<![\w])(Close|Shutdown|Hide)\(\)|Visibility\.Hidden", File.ReadAllText(Path.Combine(folder, file))));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_squatted_pipe_never_uncovers_the_screen(bool denies)
    {
        var name = NewName();
        var security = PipeServer.BuildSecurity(Me, Me);
        if (denies)
        {
            security.AddAccessRule(new PipeAccessRule(Me, PipeAccessRights.ReadData, AccessControlType.Deny));
        }
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(Token);
        await using var squatter = NamedPipeServerStreamAcl.Create(
            name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 0, 0, security);
        // Takes each caller and drops it at once. With the deny rule none gets that far.
        var dropping = Task.Run(
            async () =>
            {
                while (!stop.IsCancellationRequested)
                {
                    await squatter.WaitForConnectionAsync(stop.Token);
                    squatter.Disconnect();
                }
            },
            Token);
        var model = new ShellModel(Client(name).RequestAsync, startedByService: true, _clock, lockOn: true);

        for (var second = 0; second < 15; second++)
        {
            await model.PollAsync(Token);
            Assert.True(model.Cover);
            _clock.Pass(5);
        }

        Assert.Equal(ServiceLinkState.Rejected, model.Link);
        await stop.CancelAsync();
        // The squatter ends by cancellation, or normally when it is stopped between two waits.
        try
        {
            await dropping;
        }
        catch (OperationCanceledException)
        {
        }
    }

    [Theory]
    [InlineData(true, true, true)]
    [InlineData(true, false, false)]
    [InlineData(false, true, false)] // Started by hand.
    public async Task Started_with_the_lock_on_it_covers_until_a_state_says_otherwise(
        bool started, bool lockOn, bool covers)
    {
        var service = new FakeService { Link = ServiceLinkState.Unavailable };
        var model = new ShellModel(service.Send, started, _clock, lockOn);
        Assert.Equal(covers, model.Cover);

        for (var second = 0; second < 60; second++)
        {
            await model.PollAsync(Token);
            Assert.Equal(covers, model.Cover);
            _clock.Pass(1);
        }

        (service.Link, service.View) = (ServiceLinkState.Connected, Signed());
        await model.PollAsync(Token);
        Assert.False(model.Cover);
    }

    [Theory]
    [InlineData(null, "0", false, false)] // Started by hand.
    [InlineData("nonce", "0", true, false)]
    [InlineData("nonce", "1", true, true)]
    [InlineData("nonce", null, true, true)]
    public void The_window_reads_whether_the_lock_was_on_when_it_was_started(
        string? nonce, string? value, bool started, bool lockOn)
    {
        var settings = UiSettings.Read(
            name => name == UiSettings.NonceVariable ? nonce : name == UiSettings.LockVariable ? value : null,
            Me,
            allowDevelopmentOverrides: false);

        Assert.Equal(started, settings.Pipe.Nonce is not null);
        Assert.Equal(lockOn, settings.LockOn);
        Assert.Equal(ChildEnvironment.LockVariable, UiSettings.LockVariable);
    }

    [Theory]
    [InlineData(true, "1")]
    [InlineData(false, "0")]
    public void The_service_passes_its_lock_state_when_it_starts_the_window(bool lockOn, string value)
    {
        var system = new Sessions();
        var supervisor = new WindowSupervisor(
            system, Guest1, Ui, _ => null, _clock, NullLogger.Instance, () => lockOn);

        supervisor.Tick();

        Assert.Equal(value, system.Variables[ChildEnvironment.LockVariable]);
    }

    // ---- a window left over from a service that ended ----

    private static readonly SecurityIdentifier Guest1 = new("S-1-5-21-1-2-3-1001");

    private const string Ui = @"C:\club\ui.exe";

    [Fact]
    public void A_left_over_window_is_ended_only_once_the_new_one_has_passed_the_check()
    {
        var left = new Process(900);
        var system = new Sessions { Others = { left } };
        var supervisor = new WindowSupervisor(
            system, Guest1, Ui, _ => system.Processes[^1].Id, _clock, NullLogger.Instance);
        using var pipe = new NamedPipeServerStream(NewName());
        for (var second = 0; second < 60; second++)
        {
            supervisor.Tick();
            _clock.Pass(1);
        }
        Assert.Equal(PipeRefusal.BadNonce, supervisor.Check(pipe, "wrong"));
        supervisor.Tick();
        Assert.False(left.HasExited);
        Assert.Empty(system.Asked);

        Assert.Null(supervisor.Check(pipe, system.Nonce));
        supervisor.Tick();

        Assert.True(left.HasExited);
        Assert.False(system.Processes[0].HasExited);
        // Its own session and its own program, nothing else.
        Assert.Equal((1, Ui), Assert.Single(system.Asked));
    }

    [Fact]
    public void A_left_over_window_stays_when_the_new_one_never_starts()
    {
        var left = new Process(900);
        var system = new Sessions { Others = { left }, Fails = true };
        var supervisor = new WindowSupervisor(system, Guest1, Ui, _ => 900, _clock, NullLogger.Instance);
        using var pipe = new NamedPipeServerStream(NewName());

        for (var second = 0; second < 60; second++)
        {
            supervisor.Tick();
            Assert.Equal(PipeRefusal.NotTheWindow, supervisor.Check(pipe, ""));
            _clock.Pass(1);
        }

        Assert.False(left.HasExited);
        Assert.Empty(system.Asked);
    }

    // Real processes, of a copy of a Windows program under a name of its own. Only these are ended.
    [Fact]
    public void Only_processes_of_that_program_file_in_that_session_are_found()
    {
        var folder = Directory.CreateTempSubdirectory("club-test-");
        var name = "club-left-" + Guid.NewGuid().ToString("N") + ".exe";
        var program = Path.Combine(folder.FullName, name);
        var namesake = Path.Combine(folder.CreateSubdirectory("other").FullName, name);
        var cmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        File.Copy(cmd, program);
        File.Copy(cmd, namesake);
        using var own = System.Diagnostics.Process.GetCurrentProcess();
        var none = new Dictionary<string, string>();
        IWindowProcess Run(string file) => WindowsNative.Start(
            null, new LaunchSpec(file, none, "/k"), WindowsNative.OwnEnvironment());
        using var wanted = Run(program);
        using var other = Run(namesake);
        try
        {
            Assert.Empty(RunningPrograms.Find(own.SessionId + 1, program));
            using var found = Assert.Single(RunningPrograms.Find(own.SessionId, program.ToUpperInvariant()));
            Assert.Equal(wanted.Id, found.Id);

            found.Kill();

            Assert.True(SpinWait.SpinUntil(() => wanted.HasExited, TimeSpan.FromSeconds(30)));
            Assert.False(other.HasExited);
        }
        finally
        {
            wanted.Kill();
            other.Kill();
            // The files stay in use for a moment after the processes are ended.
            SpinWait.SpinUntil(() => wanted.HasExited && other.HasExited, TimeSpan.FromSeconds(30));
            SpinWait.SpinUntil(
                () =>
                {
                    try
                    {
                        folder.Delete(recursive: true);
                        return true;
                    }
                    catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                    {
                        return false;
                    }
                },
                TimeSpan.FromSeconds(10));
        }
    }

    // ---- the small ones ----

    [Fact]
    public async Task A_closed_message_stays_closed_after_a_lost_answer()
    {
        var (model, service) = await Window(Signed() with { MessageId = Guid.NewGuid(), Message = "Hello" });
        model.DismissMessage();

        service.Link = ServiceLinkState.Unavailable;
        await model.PollAsync(Token);
        service.Link = ServiceLinkState.Connected;
        await model.PollAsync(Token);

        Assert.Null(model.Message);
    }

    [Fact]
    public async Task A_failed_sign_out_is_not_shown_on_the_screen_of_another_session()
    {
        var (model, service) = await Window(Signed());
        service.Link = ServiceLinkState.Unavailable;
        await model.SignOutAsync(Token);
        Assert.Equal("ErrorSignOut", model.Error);

        (service.Link, service.View) = (ServiceLinkState.Connected, Signed() with { SessionId = Guid.NewGuid() });
        await model.PollAsync(Token);

        Assert.Null(model.Error);
    }

    [Theory]
    [InlineData("sign-in", PipeOutcome.WrongCredentials)]
    [InlineData("change-password", PipeOutcome.WrongCredentials)]
    [InlineData("guest", PipeOutcome.Failed)]
    public async Task A_name_the_contract_does_not_take_is_a_wrong_one(string type, PipeOutcome expected)
    {
        var (runtime, handler) = Service();
        Online(runtime.Agent);
        _refuse = new ServerRefusedException(400, "validation_failed");

        Assert.Equal(expected, (await handler.HandleAsync(Message(type), Token)).Outcome);
    }

    [Fact]
    public async Task The_longest_message_outside_the_basic_plane_comes_through_the_pipe_whole()
    {
        var (runtime, handler) = Service();
        Online(runtime.Agent);
        runtime.Agent.SeatChanged(new HostSeatStateData
        {
            ServerTime = DateTimeOffset.UnixEpoch,
            Session = new SeatSession
            {
                SessionId = Guid.NewGuid(),
                CustomerKind = CustomerKind.Member,
                DisplayName = string.Concat(Enumerable.Repeat("\U0001F600", 100)),
                StartedAt = DateTimeOffset.UnixEpoch,
            },
            StaffLocked = false,
            Maintenance = false,
        });
        var text = string.Concat(Enumerable.Repeat("\U0001F600", 300));
        runtime.Agent.CommandReceived(new HostCommandData
        {
            CommandId = Guid.NewGuid(),
            Command = HostCommandType.Message,
            Message = text + "cut",
            ExpiresInSeconds = 30,
        });
        var name = NewName();
        await using var server = Serve(name, new Check(null), handler);

        var (state, answer) = await Client(name).RequestAsync(
            new PipeRequest("state"), TimeSpan.FromSeconds(10), Token);

        Assert.Equal(ServiceLinkState.Connected, state);
        Assert.Equal(text, answer!.View!.Message);
    }

    [Theory]
    [InlineData(0, 0, 3200, 1080, true)]
    [InlineData(0.4, 0, 3200, 1080, true)] // Rounded by display scaling.
    [InlineData(200, 0, 3200, 1080, false)]
    [InlineData(0, -50, 3200, 1080, false)]
    [InlineData(0, 0, 800, 1080, false)]
    [InlineData(0, 0, 3200, 600, false)]
    public void A_window_moved_or_resized_from_outside_is_seen(
        double x, double y, double width, double height, bool there)
    {
        var bounds = CoverBounds.For(new Rect(0, 0, 3200, 1080), new Size(1920, 1080));

        Assert.Equal(there, bounds.IsAt(new Rect(x, y, width, height)));
    }

    // No covering window is made in a test, so what it does at every poll is read from the source.
    [Fact]
    public void The_cover_puts_the_window_back_and_on_top_again_at_every_poll()
    {
        var source = File.ReadAllText(
            Path.Combine(Root(), "apps", "client-shell", "src", "ClientShell.UI", "ScreenCover.cs"));

        Assert.Matches(@"changed \|\| !bounds\.IsAt\(new Rect\(window\.Left, window\.Top,", source);
        Assert.Matches(@"(?m)^        window\.Topmost = false;\r?\n        window\.Topmost = true;", source);
    }

    [Fact]
    public async Task An_answer_asked_for_before_the_pipe_was_lost_brings_nothing_back()
    {
        var (model, service) = await Window(Signed());
        var hold = new TaskCompletionSource();
        service.Hold = hold;
        var late = model.PollAsync(Token);
        service.Link = ServiceLinkState.Unavailable;
        await model.PollAsync(Token);

        hold.SetResult();
        await late;

        AssertNoUser(model, ShellScreen.NoService);
    }

    [Theory]
    [InlineData(ServiceLinkState.Unavailable, PipeOutcome.Ok)]
    [InlineData(ServiceLinkState.Rejected, PipeOutcome.Ok)]
    [InlineData(ServiceLinkState.Connected, PipeOutcome.NotAllowed)]
    public async Task A_sign_out_the_service_did_not_take_is_never_shown_as_done(
        ServiceLinkState link, PipeOutcome outcome)
    {
        var (model, service) = await Window(Signed());
        (service.Link, service.Outcome) = (link, outcome);

        await model.SignOutAsync(Token);

        Assert.Equal("ErrorSignOut", model.Error);
        Assert.NotEqual(ShellScreen.SignIn, model.Screen);

        // Still said after further lost polls, and when the session is shown again.
        await model.PollAsync(Token);
        service.Link = ServiceLinkState.Connected;
        await model.PollAsync(Token);
        Assert.Equal(ShellScreen.Session, model.Screen);
        if (link != ServiceLinkState.Connected)
        {
            Assert.Equal("ErrorSignOut", model.Error);
        }
    }

    [Fact]
    public async Task A_sign_out_names_the_session_and_the_screen_changes_with_the_answer()
    {
        var (model, service) = await Window(Signed());
        service.View = SignIn();

        await model.SignOutAsync(Token);

        Assert.Equal(Signed().SessionId, service.Requests[^1].SessionId);
        Assert.Equal(ShellScreen.SignIn, model.Screen);
        Assert.Null(model.Error);
    }

    [Fact]
    public async Task A_temporary_password_is_replaced_and_no_password_is_kept()
    {
        var (model, service) = await Window(SignIn());
        service.Outcome = PipeOutcome.PasswordChangeRequired;
        await model.SignInAsync("juan", FakePassword, Token);
        Assert.Equal(ShellScreen.NewPassword, model.Screen);

        await model.ChangePasswordAsync(FakePassword, FakeNewPassword, "different-1", Token);
        Assert.Equal("ErrorPasswordMismatch", model.Error);
        await model.ChangePasswordAsync(FakePassword, "short", "short", Token);
        Assert.Equal("ErrorPasswordTooWeak", model.Error);
        await model.ChangePasswordAsync(FakePassword, FakePassword, FakePassword, Token);
        Assert.Equal("ErrorPasswordUnchanged", model.Error);
        service.Outcome = PipeOutcome.Ok;
        await model.ChangePasswordAsync(FakePassword, FakeNewPassword, FakeNewPassword, Token);

        var sent = service.Requests[^1];
        Assert.Equal(("change-password", "juan"), (sent.Type, sent.Username));
        Assert.True(model.Busy); // Until the server's seat state arrives.
        var held = typeof(ShellModel)
            .GetFields(System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)
            .Select(field => field.GetValue(model) as string)
            .ToList();
        Assert.DoesNotContain(FakePassword, held);
        Assert.DoesNotContain(FakeNewPassword, held);

        service.View = Signed();
        await model.PollAsync(Token);
        Assert.Equal(ShellScreen.Session, model.Screen);
        Assert.False(model.Busy);
    }

    [Fact]
    public async Task A_failure_of_any_kind_on_the_pipe_drops_the_session()
    {
        var broken = false;
        var service = new FakeService { View = Signed() };
        var model = new ShellModel(
            (request, timeout, token) => broken
                ? throw new InvalidOperationException("made up")
                : service.Send(request, timeout, token),
            startedByService: true,
            _clock);
        await model.PollAsync(Token);
        broken = true;

        await model.PollAsync(Token);

        AssertNoUser(model, ShellScreen.NoService);
    }

    [Fact]
    public async Task A_wrong_password_is_shown_and_a_message_can_be_closed()
    {
        var (model, service) = await Window(SignIn() with { MessageId = Guid.NewGuid(), Message = "Hello" });
        service.Outcome = PipeOutcome.WrongCredentials;

        await model.SignInAsync("juan", FakePassword, Token);
        await model.PollAsync(Token);

        Assert.Equal("ErrorWrongCredentials", model.Error);
        Assert.Equal("Hello", model.Message);
        model.DismissMessage();
        await model.PollAsync(Token);
        Assert.Null(model.Message);
    }

    [Fact]
    public void Every_text_the_screens_ask_for_exists()
    {
        var keys = Enum.GetNames<ShellScreen>().Select(n => "Screen" + n)
            .Concat(Enum.GetNames<RefusalReason>().Select(n => "Refused" + n))
            .Concat(Enum.GetNames<PipeOutcome>().Where(n => n != "Ok").Select(n => "Error" + n))
            .Concat(["ErrorMissing", "ErrorPasswordMismatch", "ErrorNoAnswer", "ErrorSignOut"]);

        Assert.All(keys, key => Assert.False(string.IsNullOrWhiteSpace(Strings.Get(key))));
    }

    [Fact]
    public void A_covering_window_spans_every_monitor_with_the_form_on_the_primary_one()
    {
        // A second monitor to the left and lower than the primary one.
        var bounds = CoverBounds.For(new Rect(-1280, 0, 3200, 1224), new Size(1920, 1080));

        Assert.Equal(new Rect(-1280, 0, 3200, 1224), bounds.Window);
        Assert.Equal(new Rect(1280, 0, 1920, 1080), bounds.Content);
    }

    // ---- a hung window ----

    [Fact]
    public void A_window_that_stops_asking_is_ended_and_started_again()
    {
        var system = new Sessions();
        var supervisor = new WindowSupervisor(
            system, new SecurityIdentifier("S-1-5-21-1-2-3-1001"), @"C:\club\ui.exe",
            _ => system.Processes[^1].Id, _clock, NullLogger.Instance);
        supervisor.Tick();
        using var pipe = new NamedPipeServerStream(NewName());
        void Ask() => Assert.Null(supervisor.Check(pipe, system.Nonce));
        void Run(int seconds)
        {
            for (var i = 0; i < seconds; i++)
            {
                _clock.Pass(1);
                supervisor.Tick();
            }
        }

        Ask();
        Run(25);
        Ask();
        Run(29);
        Assert.False(system.Processes[0].HasExited);
        Run(5);

        Assert.True(system.Processes[0].HasExited);
        Assert.Equal(2, system.Processes.Count);
    }

    private sealed class Sessions : ISessionSystem
    {
        public List<Process> Processes { get; } = [];

        public string Nonce { get; private set; } = "";

        public IReadOnlyDictionary<string, string> Variables { get; private set; } = new Dictionary<string, string>();

        public List<Process> Others { get; } = [];

        public List<(int Session, string Program)> Asked { get; } = [];

        public bool Fails { get; init; }

        public IReadOnlyList<IWindowProcess> Running(int sessionId, string program)
        {
            Asked.Add((sessionId, program));
            return [.. Others, .. Processes];
        }

        IReadOnlyList<GuestSession> ISessionSystem.Sessions() =>
            [new GuestSession(1, new SecurityIdentifier("S-1-5-21-1-2-3-1001"), false)];

        public IWindowProcess Start(int sessionId, SecurityIdentifier account, LaunchSpec spec)
        {
            if (Fails)
            {
                throw new InvalidOperationException("made up");
            }
            Variables = spec.Variables;
            Nonce = spec.Variables[ChildEnvironment.NonceVariable];
            var process = new Process(Processes.Count + 1);
            Processes.Add(process);
            return process;
        }
    }

    private sealed class Process(int id) : IWindowProcess
    {
        public int Id => id;

        public bool HasExited { get; private set; }

        public void Kill() => HasExited = true;

        public void Dispose()
        {
        }
    }

    private sealed class Clock : TimeProvider
    {
        private long _ticks = 1_000_000;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => _ticks;

        public void Pass(double seconds) => _ticks += (long)(seconds * TimeSpan.TicksPerSecond);
    }
}
