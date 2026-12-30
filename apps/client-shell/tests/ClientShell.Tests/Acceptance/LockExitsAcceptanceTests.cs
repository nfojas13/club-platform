// Acceptance tests for P2-20, ways out of the lock: its ten criteria and ADR 0026. Named C1..C10 after
// the criteria. No window covers anything: sessions, processes, the server and time are made up. The one
// test that runs the real service has the lock off and uses sort.exe in place of the window.
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Pipes;
using System.Security.Claims;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using ClientShell.Core;
using ClientShell.Ipc;
using ClientShell.Service;
using ClientShell.UI;
using Club.Contracts;
using Club.WindowsShared;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClientShell.Tests;

public class LockExitsAcceptanceTests
{
    private const string Program = @"C:\club\ClientShell.UI.exe";
    private const string FakeStaffCode = "made-up-4821";

    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;
    private static readonly SecurityIdentifier Guest = new("S-1-5-21-1111111111-2222222222-3333333333-1001");
    private static readonly SecurityIdentifier Admin = new("S-1-5-21-1111111111-2222222222-3333333333-500");

    // New at every run: no code or hash is in the repository.
    private static readonly string Code = RecoveryCodeHash.NewCode();
    private static readonly string Hash = RecoveryCodeHash.Create(Code);

    private readonly Clock _clock = new();
    private readonly List<string> _posts = [];
    private readonly Lines _log = new();
    private Exception? _server;

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static string NewName() => "club-accept-p220-" + Guid.NewGuid().ToString("N");

    // ---- C1: the staff code, checked by the server ----

    [Fact]
    public async Task C1_the_staff_code_unlocks_only_when_the_server_says_so_every_time()
    {
        var (agent, handler) = Service();
        Online(agent, StationLockMode.Lock_on);

        var first = await Ask(handler, PipeProtocol.StaffUnlock, FakeStaffCode);
        Assert.Equal(PipeOutcome.Ok, first.Outcome);
        Assert.False(first.View.ScreenLocked);
        await Ask(handler, PipeProtocol.LockAgain);

        // Nothing was remembered on the PC: the same code, with the server gone or refusing, opens nothing.
        _server = new HttpRequestException("made up");
        Assert.Equal(PipeOutcome.Offline, (await Ask(handler, PipeProtocol.StaffUnlock, FakeStaffCode)).Outcome);
        _server = new ServerRefusedException(403, "invalid_staff_code");
        var refused = await Ask(handler, PipeProtocol.StaffUnlock, FakeStaffCode);

        Assert.Equal(PipeOutcome.WrongCode, refused.Outcome);
        Assert.True(refused.View.ScreenLocked);
        Assert.Equal(3, _posts.Count(p => p == "client/staff-unlock"));
    }

    [Fact]
    public async Task C1_the_wait_the_server_asks_for_is_shown_and_the_PC_stays_locked()
    {
        var (agent, handler) = Service();
        Online(agent, StationLockMode.Lock_on);
        _server = new ServerRefusedException(429, "rate_limited");

        var reply = await Ask(handler, PipeProtocol.StaffUnlock, FakeStaffCode);

        Assert.Equal(PipeOutcome.TooManyAttempts, reply.Outcome);
        Assert.True(reply.View.ScreenLocked);
    }

    [Fact]
    public async Task C1_no_code_reaches_the_log_or_the_view()
    {
        var (agent, handler) = Service();
        Online(agent, StationLockMode.Lock_on);

        var staff = await Ask(handler, PipeProtocol.StaffUnlock, FakeStaffCode);
        await Ask(handler, PipeProtocol.LockAgain);
        await Ask(handler, PipeProtocol.RecoveryUnlock, "wrong-" + Code);
        var recovery = await Ask(handler, PipeProtocol.RecoveryUnlock, Code);

        Assert.Equal(PipeOutcome.Ok, recovery.Outcome);
        var all = string.Join('\n', _log.All) + staff.View + recovery.View;
        Assert.DoesNotContain(FakeStaffCode, all, StringComparison.Ordinal);
        Assert.DoesNotContain(Code, all, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(PipeProtocol.StaffUnlock)]
    [InlineData(PipeProtocol.RecoveryUnlock)]
    [InlineData(PipeProtocol.LockAgain)]
    public async Task C1_only_the_window_the_service_started_can_use_a_way_in(string command)
    {
        var system = new FakeSystem { Signed = [new(1, Guest, false)] };
        var supervisor = new WindowSupervisor(
            system, Guest, Program, _ => system.Started[0].Id, _clock, NullLogger.Instance);
        supervisor.Tick();
        var asked = 0;
        var name = NewName();
        await using var pipe = new PipeServer(new PipeServerOptions
        {
            PipeName = name,
            ServiceAccount = Me,
            ClientAccount = Me,
            CallerCheck = supervisor,
            Handler = (_, _) =>
            {
                Interlocked.Increment(ref asked);
                return Task.FromResult(new PipeReply(PipeOutcome.Ok, new PipeView { Situation = ClientPhase.Locked, ScreenLocked = true, LockEnabled = true }));
            },
        });
        pipe.Start();
        var stranger = new PipeClient(new PipeClientOptions
        {
            PipeName = name,
            ExpectedServiceAccount = Me,
            Nonce = new string('A', 64),
        });
        var request = new PipeRequest(command) { Code = command == PipeProtocol.LockAgain ? null : Code };

        var (_, answer) = await stranger.RequestAsync(request, TimeSpan.FromSeconds(5), Token);

        Assert.Null(answer);
        Assert.Equal(0, asked);
    }

    // ---- C2: the recovery code, with no server ----

    [Fact]
    public async Task C2_the_recovery_code_opens_a_PC_that_has_never_had_a_server()
    {
        // The service as it is right after boot: its own runtime, no address, no setup code, no token.
        var runtime = Booted(Hash);
        var handler = new PipeCommandHandler(runtime);
        Assert.True(runtime.Agent.View().ScreenLocked);
        var staff = await Ask(handler, PipeProtocol.StaffUnlock, FakeStaffCode);
        Assert.Equal(PipeOutcome.Offline, staff.Outcome);
        Assert.True(staff.View.ScreenLocked);

        var typed = Code.Replace("-", "", StringComparison.Ordinal).ToLowerInvariant();
        var reply = await Ask(handler, PipeProtocol.RecoveryUnlock, typed);

        Assert.Equal(PipeOutcome.Ok, reply.Outcome);
        Assert.False(reply.View.ScreenLocked);
        Assert.Equal(ClientPhase.StaffMode, reply.View.Situation);
    }

    [Fact]
    public async Task C2_the_recovery_code_opens_a_PC_the_server_refuses()
    {
        var (agent, handler) = Service();
        Online(agent, StationLockMode.Lock_on);
        agent.Refused(DeviceRefusal.Blocked);
        Assert.Equal(ClientPhase.Refused, agent.View().Situation);
        Assert.True(agent.View().ScreenLocked);

        Assert.Equal(PipeOutcome.Ok, (await Ask(handler, PipeProtocol.RecoveryUnlock, Code)).Outcome);
        Assert.False(agent.View().ScreenLocked);
    }

    [Fact]
    public async Task C2_five_wrong_recovery_codes_then_a_wait()
    {
        var (_, handler) = Service();
        for (var i = 0; i < 5; i++)
        {
            Assert.Equal(PipeOutcome.WrongCode, (await Ask(handler, PipeProtocol.RecoveryUnlock, "wrong")).Outcome);
        }

        var waiting = await Ask(handler, PipeProtocol.RecoveryUnlock, Code);
        Assert.Equal(PipeOutcome.TooManyAttempts, waiting.Outcome);
        Assert.True(waiting.View.ScreenLocked);
        _clock.Pass(3600);
        Assert.Equal(PipeOutcome.Ok, (await Ask(handler, PipeProtocol.RecoveryUnlock, Code)).Outcome);
    }

    [Fact]
    public async Task C2_the_tool_prints_a_code_and_its_hash_and_starts_nothing()
    {
        var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "ClientShell.Service.exe"))
        {
            RedirectStandardOutput = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        start.ArgumentList.Add("--make-recovery-code");
        using var process = Process.Start(start)!;
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(Token);
        limit.CancelAfter(TimeSpan.FromSeconds(30));
        var output = await process.StandardOutput.ReadToEndAsync(limit.Token);
        await process.WaitForExitAsync(limit.Token);

        Assert.Equal(0, process.ExitCode);
        var lines = output.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        Assert.Equal(2, lines.Length);
        var code = lines[0].Split('=', 2)[1];
        Assert.Equal(20, code.Replace("-", "", StringComparison.Ordinal).Length);
        Assert.StartsWith("Recovery:CodeHash=PBKDF2-SHA256$", lines[1], StringComparison.Ordinal);
        Assert.True(RecoveryCodeHash.Parse(lines[1].Split('=', 2)[1]).Matches(code));
        Assert.DoesNotContain(code.Replace("-", "", StringComparison.Ordinal), lines[1], StringComparison.Ordinal);
    }

    [Fact]
    public void C2_no_recovery_hash_is_shipped_with_the_client()
    {
        var files = Directory.EnumerateFiles(Path.Combine(Root(), "apps", "client-shell", "src"), "*.json",
                SearchOption.AllDirectories)
            .Where(f => Path.GetFileName(f).StartsWith("appsettings", StringComparison.OrdinalIgnoreCase));

        Assert.All(files, f => Assert.DoesNotContain("PBKDF2-SHA256$", File.ReadAllText(f), StringComparison.Ordinal));
    }

    // ---- C3: the lock switch and the trial release ----

    [Theory]
    [InlineData(StationLockMode.Lock_on, false, true)]
    [InlineData(StationLockMode.Lock_on, true, true)]
    [InlineData(StationLockMode.Lock_off, false, false)]
    [InlineData(StationLockMode.Lock_off, true, false)]
    [InlineData(StationLockMode.Follow_image, false, false)]
    [InlineData(StationLockMode.Follow_image, true, true)]
    public void C3_the_seat_setting_and_the_image_default_decide_the_lock(
        StationLockMode mode, bool image, bool locked)
    {
        var (agent, _) = Service(image);

        Online(agent, mode);

        Assert.Equal(locked, agent.View().ScreenLocked);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(5)]
    [InlineData(60)]
    public void C3_a_trial_release_frees_the_PC_after_N_minutes_and_not_a_second_sooner(int minutes)
    {
        var (agent, _) = Service();
        Online(agent, StationLockMode.Lock_on, minutes);
        for (var second = 0; second < (minutes * 60) - 1; second++)
        {
            _clock.Pass(1);
            agent.SeatChanged(Seat(null));
        }

        Assert.True(agent.View().ScreenLocked);
        Assert.Equal(1, agent.View().TrialReleaseSeconds);
        _clock.Pass(1);
        Assert.False(agent.View().ScreenLocked);
        Assert.Equal(0, agent.View().TrialReleaseSeconds);
    }

    [Fact]
    public async Task C3_the_screen_counts_down_then_uncovers_says_so_and_stays_free_without_the_service()
    {
        var view = new PipeView
        {
            Situation = ClientPhase.Locked,
            ScreenLocked = true,
            LockEnabled = true,
            TrialReleaseSeconds = 90,
        };
        var up = true;
        var model = Model(() => up ? view : null);
        await model.PollAsync(Token);
        Assert.True(model.Cover);
        Assert.Equal(90, model.TrialReleaseSeconds);

        view = view with { ScreenLocked = false, TrialReleaseSeconds = 0 };
        await model.PollAsync(Token);
        Assert.False(model.Cover);
        Assert.Equal(0, model.TrialReleaseSeconds);

        up = false;
        for (var i = 0; i < 10; i++)
        {
            await model.PollAsync(Token);
        }

        Assert.False(model.Cover);
    }

    [Fact]
    public void C3_the_trial_release_and_every_refusal_are_worded_in_English_and_Filipino()
    {
        var keys = Enum.GetValues<PipeOutcome>()
            .Where(o => o is PipeOutcome.WrongCode or PipeOutcome.NoStaffCode or PipeOutcome.NoRecoveryCode
                or PipeOutcome.TooManyAttempts or PipeOutcome.Offline or PipeOutcome.NotAllowed)
            .Select(o => "Error" + o)
            .Concat(["TrialReleaseIn", "TrialReleased", "Staff", "Code", "UnlockStaff", "UnlockRecovery",
                "LockAgain", "StaffModeHint", "ScreenStaffMode"])
            .ToList();
        var folder = Path.Combine(Root(), "apps", "client-shell", "src", "ClientShell.UI", "Resources");
        foreach (var file in new[] { "Strings.resx", "Strings.fil.resx" })
        {
            var texts = XDocument.Load(Path.Combine(folder, file)).Root!.Elements("data")
                .ToDictionary(e => e.Attribute("name")!.Value, e => e.Element("value")!.Value);
            Assert.All(keys, k => Assert.False(string.IsNullOrWhiteSpace(texts.GetValueOrDefault(k)), $"{file}: {k}"));
            Assert.Contains("{0}", texts["TrialReleaseIn"], StringComparison.Ordinal);
        }
    }

    // ---- C4: a stop on purpose closes the window, a crash does not unlock ----

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task C4_the_window_is_closed_by_a_stop_on_purpose_and_only_by_that(bool onPurpose)
    {
        var system = new FakeSystem { Signed = [new(1, Guest, false)] };
        var stop = new StopRequest();
        using var service = new WindowSupervisionService(Supervisor(system), NullLogger.Instance, stop);
        await service.StartAsync(Token);
        for (var i = 0; i < 200 && system.Started.Count == 0; i++)
        {
            await Task.Delay(50, Token);
        }
        var window = Assert.Single(system.Started);

        if (onPurpose)
        {
            stop.Set();
        }
        await service.StopAsync(Token);

        Assert.Equal(onPurpose, window.HasExited);
    }

    [Theory]
    [InlineData(ClientPhase.Locked)]
    [InlineData(ClientPhase.SignedIn)]
    public async Task C4_a_window_that_loses_the_service_covers_the_screen(ClientPhase before)
    {
        var view = new PipeView
        {
            Situation = before,
            ScreenLocked = before == ClientPhase.Locked,
            LockEnabled = true,
        };
        var up = true;
        var model = Model(() => up ? view : null);
        await model.PollAsync(Token);

        up = false;
        for (var i = 0; i < 10; i++)
        {
            await model.PollAsync(Token);
        }

        Assert.True(model.Cover);
    }

    // ---- C5: an administrator is never locked ----

    [Fact]
    public void C5_this_accounts_administrator_membership_is_recognised()
    {
        using var identity = WindowsIdentity.GetCurrent();
        var administrators = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null).Value;
        var member = identity.Claims.Any(c => c.Value == administrators);

        Assert.Equal(member, UiSettings.IsAdministrator(identity.Claims));
        Assert.False(UiSettings.IsAdministrator([new Claim(ClaimTypes.Name, administrators)]));
    }

    [Theory]
    [InlineData(ClientPhase.SearchingForServer)]
    [InlineData(ClientPhase.Refused)]
    [InlineData(ClientPhase.Locked)]
    [InlineData(ClientPhase.StaffLocked)]
    [InlineData(ClientPhase.Maintenance)]
    public async Task C5_an_administrators_window_covers_in_no_state(ClientPhase situation)
    {
        var up = true;
        var view = new PipeView { Situation = situation, ScreenLocked = true, LockEnabled = true };
        var model = Model(() => up ? view : null, administrator: true);
        Assert.False(model.Cover);
        await model.PollAsync(Token);
        Assert.False(model.Cover);

        up = false;
        for (var i = 0; i < 10; i++)
        {
            await model.PollAsync(Token);
        }

        Assert.False(model.Cover);
    }

    [Fact]
    public void C5_no_window_is_started_in_an_administrators_session()
    {
        var system = new FakeSystem { Signed = [new(1, Admin, false)] };

        Supervisor(system).Tick();

        Assert.Empty(system.Started);
    }

    // ---- C6: the trial checklist ----

    [Theory]
    [InlineData("Trial release")]
    [InlineData("Administrator")]
    [InlineData("Stop the service")]
    [InlineData("Staff code")]
    [InlineData("Lock switch")]
    [InlineData("Change the image")]
    [InlineData("Recovery code")]
    public void C6_each_way_out_is_a_numbered_step(string way)
    {
        Assert.Single(Steps(), s => s.Contains("**" + way, StringComparison.Ordinal));
    }

    [Fact]
    public void C6_the_steps_are_numbered_in_order_and_Safe_Mode_is_not_one()
    {
        var steps = Steps();

        Assert.Equal(Enumerable.Range(1, 7), steps.Select(s => int.Parse(s.Split('.')[0], null)));
        Assert.DoesNotContain(steps, s => s.Contains("Safe Mode", StringComparison.OrdinalIgnoreCase));
    }

    // ---- C7: a clean stop also ends windows left over from an earlier run ----

    [Fact]
    public void C7_a_stop_ends_a_left_over_window_when_this_run_never_even_started_one()
    {
        var left = new FakeProcess(900);
        var system = new FakeSystem { Signed = [new(1, Guest, false)], Left = [left] };

        Supervisor(system).Stop();

        Assert.True(left.HasExited);
    }

    // ---- C8: with the lock default off, leftover windows wait for the server's config ----

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, true)]
    public void C8_without_config_a_left_over_window_is_ended_only_when_the_image_locks(bool image, bool ended)
    {
        var (agent, _) = Service(image);
        var left = new FakeProcess(900);
        var system = new FakeSystem { Signed = [new(1, Guest, false)], Left = [left] };
        Heard(system, agent);

        Assert.Equal(ended, left.HasExited);
    }

    [Theory]
    [InlineData(StationLockMode.Lock_on)]
    [InlineData(StationLockMode.Lock_off)]
    [InlineData(StationLockMode.Follow_image)]
    public void C8_the_left_over_window_is_ended_once_the_config_has_arrived(StationLockMode mode)
    {
        var (agent, _) = Service(image: false);
        var left = new FakeProcess(900);
        var system = new FakeSystem { Signed = [new(1, Guest, false)], Left = [left] };
        var supervisor = Heard(system, agent);
        agent.Connected();
        Assert.False(left.HasExited);

        Online(agent, mode);
        supervisor.Tick();

        Assert.True(left.HasExited);
    }

    // ---- C9: a second copy of the service starts no windows ----

    [Fact]
    public async Task C9_a_second_real_service_on_a_taken_pipe_starts_no_window()
    {
        var sort = Path.Combine(Environment.SystemDirectory, "sort.exe");
        string[] arguments = [$"--Pipe:Name={NewName()}", $"--Window:Program={sort}", "--Lock:Default=off"];
#if DEBUG
        using var first = new RealService(arguments);
        await first.WaitForLog("Started the window");
        using var second = new RealService(arguments);
        await second.WaitForLog("pipe");
        await Task.Delay(TimeSpan.FromSeconds(8), Token);

        Assert.True(second.Running);
        Assert.DoesNotContain("Listening on pipe", second.Log);
        Assert.DoesNotContain("Started the window", second.Log);
#else
        // A release service starts no window from a setting.
        using var release = new RealService(arguments);
        Assert.NotEqual(0, await release.ExitCode());
#endif
    }

    // ---- C10: a window that hangs before its first request is replaced ----

    [Fact]
    public void C10_a_window_that_never_asks_is_ended_and_another_started()
    {
        var system = new FakeSystem { Signed = [new(1, Guest, false)] };
        var supervisor = Supervisor(system);
        supervisor.Tick();

        for (var i = 0; i < 100; i++)
        {
            _clock.Pass(1);
            supervisor.Tick();
        }

        Assert.True(system.Started[0].HasExited);
        Assert.Equal(2, system.Started.Count);
        Assert.False(system.Started[1].HasExited);
    }

    // ---- made-up parts ----

    private (ClientAgent Agent, PipeCommandHandler Handler) Service(bool image = true)
    {
        var agent = new ClientAgent(
            new ClientStateMachine(image, _clock), (_, _) => Task.CompletedTask, _log, _clock);
        var runtime = new ClientRuntime(
            agent,
            (path, _, _) =>
            {
                _posts.Add(path);
                return _server is null ? Task.CompletedTask : Task.FromException(_server);
            },
            new RecoveryCodeCheck(RecoveryCodeHash.Parse(Hash), _clock));
        return (agent, new PipeCommandHandler(runtime));
    }

    private static ClientRuntime Booted(string hash) => new(
        new ServiceSettings(
            new PipeServerOptions { PipeName = NewName(), ServiceAccount = Me, ClientAccount = Me },
            null,
            TimeSpan.FromSeconds(30),
            LockByDefault: true,
            RecoveryHash: RecoveryCodeHash.Parse(hash)),
        NullLogger<ClientRuntime>.Instance);

    private static Task<PipeReply> Ask(PipeCommandHandler handler, string type, string? code = null) =>
        handler.HandleAsync(
            new PipeMessage { V = PipeProtocol.Version, Type = type, Id = Guid.NewGuid(), Code = code }, Token);

    private static void Online(ClientAgent agent, StationLockMode mode, int? trial = null)
    {
        agent.Connected();
        agent.Configured(new HostConfigData
        {
            StationId = Guid.NewGuid(),
            StationNumber = 1,
            StationName = "PC 1",
            LockMode = mode,
            TrialReleaseMinutes = trial,
            GuestSignInEnabled = true,
            OfflineTimeoutSeconds = 180,
        });
        agent.SeatChanged(Seat(null));
    }

    private static HostSeatStateData Seat(SeatSession? session) => new()
    {
        ServerTime = DateTimeOffset.UnixEpoch,
        Session = session,
        StaffLocked = false,
        Maintenance = false,
    };

    private ShellModel Model(Func<PipeView?> view, bool administrator = false) => new(
        (_, _, _) => Task.FromResult(view() is { } now
            ? (ServiceLinkState.Connected, (PipeMessage?)new PipeMessage
            {
                V = PipeProtocol.Version,
                Type = PipeProtocol.Result,
                Id = Guid.NewGuid(),
                Outcome = PipeOutcome.Ok,
                View = now,
            })
            : (ServiceLinkState.Unavailable, null)),
        startedByService: true,
        _clock,
        lockOn: true,
        neverCover: administrator);

    private WindowSupervisor Supervisor(FakeSystem system) =>
        new(system, Guest, Program, _ => null, _clock, NullLogger.Instance);

    // A supervisor wired as the service wires it, whose new window has made its first request.
    private WindowSupervisor Heard(FakeSystem system, ClientAgent agent)
    {
        var supervisor = new WindowSupervisor(
            system, Guest, Program, _ => system.Started[0].Id, _clock, NullLogger.Instance,
            () => agent.LockEnabled, () => agent.LockKnown);
        supervisor.Tick();
        using var pipe = new NamedPipeServerStream(NewName());
        Assert.Null(supervisor.Check(pipe, system.Nonce));
        supervisor.Tick();
        return supervisor;
    }

    private static string Root()
    {
        var folder = new DirectoryInfo(AppContext.BaseDirectory);
        while (folder is not null && !File.Exists(Path.Combine(folder.FullName, "CLAUDE.md")))
        {
            folder = folder.Parent;
        }
        return folder!.FullName;
    }

    // The numbered steps under "Ways out", each with its following lines.
    private static List<string> Steps()
    {
        var text = File.ReadAllText(Path.Combine(Root(), "docs", "PC-TRIAL-CHECKLIST.md"))
            .Replace("\r", "", StringComparison.Ordinal);
        var section = text.Split("\n## Ways out\n")[1].Split("\n## ")[0];
        return [.. Regex.Matches(section, @"^\d+\. \[ \].*(\n {3}.*)*", RegexOptions.Multiline).Select(m => m.Value)];
    }

    private sealed class Clock : TimeProvider
    {
        private long _ticks;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => _ticks;

        public void Pass(double seconds) => _ticks += (long)(seconds * TimeSpan.TicksPerSecond);
    }

    private sealed class Lines : ILogger
    {
        public ConcurrentQueue<string> All { get; } = new();

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter) => All.Enqueue(formatter(state, exception) + exception);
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

        public List<FakeProcess> Left { get; init; } = [];

        public List<FakeProcess> Started { get; } = [];

        public string? Nonce { get; private set; }

        public IReadOnlyList<GuestSession> Sessions() => Signed;

        public IWindowProcess Start(int sessionId, SecurityIdentifier account, LaunchSpec spec)
        {
            Nonce = spec.Variables[ChildEnvironment.NonceVariable];
            var process = new FakeProcess(100 + Started.Count);
            Started.Add(process);
            return process;
        }

        public IReadOnlyList<IWindowProcess> Running(int sessionId, string program) => [.. Left];
    }

    private sealed class RealService : IDisposable
    {
        private readonly Process _process;
        private readonly ConcurrentQueue<string> _output = new();

        public RealService(params string[] arguments)
        {
            var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "ClientShell.Service.exe"))
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            foreach (var argument in arguments)
            {
                start.ArgumentList.Add(argument);
            }
            foreach (var key in start.Environment.Keys
                .Where(k => new[] { "Pipe__", "Server__", "Window__", "Lock__", "Recovery__" }
                    .Any(p => k.StartsWith(p, StringComparison.OrdinalIgnoreCase)))
                .ToList())
            {
                start.Environment.Remove(key);
            }
            _process = Process.Start(start)!;
            _process.OutputDataReceived += (_, e) => { if (e.Data is not null) _output.Enqueue(e.Data); };
            _process.ErrorDataReceived += (_, e) => { if (e.Data is not null) _output.Enqueue(e.Data); };
            _process.BeginOutputReadLine();
            _process.BeginErrorReadLine();
        }

        public bool Running => !_process.HasExited;

        public string Log => string.Join('\n', _output);

        public async Task WaitForLog(string text)
        {
            var clock = Stopwatch.StartNew();
            while (!Log.Contains(text, StringComparison.Ordinal))
            {
                Assert.True(clock.Elapsed < TimeSpan.FromSeconds(30) && Running, $"'{text}' was not logged:\n{Log}");
                await Task.Delay(25, Token);
            }
        }

        public async Task<int> ExitCode()
        {
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(Token);
            limit.CancelAfter(TimeSpan.FromSeconds(30));
            await _process.WaitForExitAsync(limit.Token);
            return _process.ExitCode;
        }

        // Only what this test started: the service and its stand-in windows.
        public void Dispose()
        {
            if (!_process.HasExited)
            {
                _process.Kill(entireProcessTree: true);
                _process.WaitForExit(10000);
            }
            _process.Dispose();
        }
    }
}
