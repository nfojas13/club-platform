// Acceptance tests for P2-21 "Commands on the PC", written from the criteria in docs/PLAN.md, business
// rule 1 and HostCommandData in the contract. Nothing here can restart or switch off a computer: the
// power controls are made up, or the one that only logs. No window is ever shown.
using System.Collections.Concurrent;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Threading;
using ClientShell.Core;
using ClientShell.Ipc;
using ClientShell.Service;
using ClientShell.UI;
using Club.Contracts;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClientShell.Tests.Acceptance;

public class CommandsAcceptanceTests
{
    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    // ---------------------------------------------------------------- criterion 1: only over the server

    [Fact]
    public void P2_21_C1_the_window_has_nothing_it_can_ask_that_is_a_command_of_the_server()
    {
        Assert.Equal(
            [
                "change-password", "guest", "lock-again", "ping", "recovery-unlock", "sign-in", "sign-out",
                "staff-unlock", "state",
            ],
            PipeProtocol.Commands.Order(StringComparer.Ordinal));
    }

    [Theory]
    [InlineData("message")]
    [InlineData("restart")]
    [InlineData("shutdown")]
    [InlineData("host.command")]
    [InlineData("command_result")]
    public async Task P2_21_C1_a_command_sent_down_the_pipe_is_refused_and_nothing_happens(string type)
    {
        await using var pc = new Pc();

        var (_, answer) = await pc.Client.RequestAsync(new PipeRequest(type), TimeSpan.FromSeconds(10), Token);

        Assert.Null(answer?.View);
        Assert.Empty(pc.Power.Asked);
        Assert.Empty(pc.Results);
        Assert.Null(pc.Agent.View().Message);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task P2_21_C1_nothing_the_window_may_ask_restarts_shuts_down_or_shows_a_message(bool signedIn)
    {
        await using var pc = new Pc();
        var session = Guid.NewGuid();
        pc.Seat(signedIn ? session : null);
        var handler = new PipeCommandHandler(new ClientRuntime(pc.Agent, (_, _, _) => Task.CompletedTask));

        foreach (var type in PipeProtocol.Commands)
        {
            await handler.HandleAsync(
                new PipeMessage
                {
                    V = 1,
                    Type = type,
                    Id = Guid.NewGuid(),
                    Username = "restart",
                    Password = "shutdown",
                    NewPassword = "shutdown /s /t 0",
                    Code = "shutdown",
                    SessionId = session,
                },
                Token);
        }

        Assert.Empty(pc.Power.Asked);
        Assert.Empty(pc.Results);
        Assert.Null(pc.Agent.View().Message);
    }

    [Fact]
    public void P2_21_C1_the_window_the_pipe_and_the_state_machine_know_nothing_of_the_power_control()
    {
        var reach = new Regex(@"IPowerControl|PowerAction|PowerControl|CommandReceived|HostCommand");

        var found = new[] { "ClientShell.UI", "ClientShell.Ipc", "ClientShell.Core" }
            .SelectMany(Sources)
            .Append(Path.Combine(Source, "ClientShell.Service", "PipeCommandHandler.cs"))
            .Append(Path.Combine(Source, "ClientShell.Service", "PipeHostService.cs"))
            .Where(file => reach.IsMatch(File.ReadAllText(file)))
            .ToList();

        Assert.Empty(found);
    }

    // ------------------------------------------------- criterion 2: expired or repeated ids, reported

    [Theory]
    [InlineData(HostCommandType.Message)]
    [InlineData(HostCommandType.Restart)]
    [InlineData(HostCommandType.Shutdown)]
    public async Task P2_21_C2_no_command_within_the_contract_is_ever_taken_for_expired(HostCommandType type)
    {
        await using var pc = new Pc();

        for (var life = 1; life <= 30; life++)
        {
            // The PC's own clock is wildly wrong and jumps; only the life counted from receipt matters.
            pc.Clock.WallClock = life % 2 == 0 ? DateTimeOffset.MinValue.AddDays(1) : DateTimeOffset.MaxValue.AddDays(-1);
            // Time passing before the command arrives is none of its life.
            pc.Clock.Pass(3600);

            pc.Receive(type, "Hello", life);

            Assert.Equal(CommandOutcome.Done, pc.Results.Last().Outcome);
        }
    }

    [Theory]
    [InlineData(HostCommandType.Message, 0)]
    [InlineData(HostCommandType.Restart, 0)]
    [InlineData(HostCommandType.Restart, -1)]
    [InlineData(HostCommandType.Shutdown, 0)]
    [InlineData(HostCommandType.Shutdown, int.MinValue)]
    public async Task P2_21_C2_a_command_with_no_life_left_is_ignored_and_reported_as_expired(
        HostCommandType type, int life)
    {
        await using var pc = new Pc();
        var id = Guid.NewGuid();

        pc.Receive(type, "Hello", life, id);

        Assert.Empty(pc.Power.Asked);
        Assert.Null(pc.Agent.View().Message);
        Assert.Equal((id, CommandOutcome.Expired), Assert.Single(pc.Results));
    }

    [Theory]
    [InlineData(HostCommandType.Restart)]
    [InlineData(HostCommandType.Shutdown)]
    public async Task P2_21_C2_a_repeated_restart_or_shut_down_runs_once_also_after_a_reconnect(HostCommandType type)
    {
        await using var pc = new Pc();
        var id = Guid.NewGuid();

        pc.Receive(type, id: id);
        pc.Agent.Disconnected();
        pc.Agent.Connected();
        pc.Receive(type, id: id);

        Assert.Single(pc.Power.Asked);
        Assert.Equal([(id, CommandOutcome.Done), (id, CommandOutcome.Duplicate)], pc.Results);
    }

    [Fact]
    public async Task P2_21_C2_an_id_seen_once_is_ignored_whatever_comes_with_it_the_second_time()
    {
        await using var pc = new Pc();
        var shown = Guid.NewGuid();
        var expired = Guid.NewGuid();

        pc.Receive(HostCommandType.Message, "first", id: shown);
        pc.Receive(HostCommandType.Shutdown, id: shown);
        pc.Receive(HostCommandType.Restart, life: 0, id: expired);
        pc.Receive(HostCommandType.Restart, life: 30, id: expired);

        Assert.Empty(pc.Power.Asked);
        Assert.Equal("first", pc.Agent.View().Message);
        Assert.Equal(
            [CommandOutcome.Done, CommandOutcome.Duplicate, CommandOutcome.Expired, CommandOutcome.Duplicate],
            pc.Results.Select(result => result.Outcome));
    }

    [Fact]
    public async Task P2_21_C2_a_command_that_failed_is_not_tried_again_when_it_comes_again()
    {
        await using var pc = new Pc();
        var id = Guid.NewGuid();
        pc.Power.Takes = false;

        pc.Receive(HostCommandType.Restart, id: id);
        pc.Power.Takes = true;
        pc.Receive(HostCommandType.Restart, id: id);

        Assert.Single(pc.Power.Asked);
        Assert.Equal([CommandOutcome.Failed, CommandOutcome.Duplicate], pc.Results.Select(result => result.Outcome));
    }

    [Fact]
    public async Task P2_21_C2_a_repeated_message_neither_comes_back_nor_gets_a_new_minute()
    {
        await using var pc = new Pc();
        var id = Guid.NewGuid();

        pc.Receive(HostCommandType.Message, "once", id: id);
        pc.Clock.Pass(40);
        pc.Receive(HostCommandType.Message, "once", id: id);
        pc.Clock.Pass(20);
        Assert.Null(pc.Agent.View().Message);
        pc.Receive(HostCommandType.Message, "once", id: id);

        Assert.Null(pc.Agent.View().Message);
    }

    [Fact]
    public async Task P2_21_C2_one_id_arriving_many_times_at_once_runs_once()
    {
        await using var pc = new Pc();
        var id = Guid.NewGuid();

        Parallel.For(0, 200, _ => pc.Receive(HostCommandType.Restart, id: id));

        Assert.Single(pc.Power.Asked);
        Assert.Equal(200, pc.Results.Count);
        Assert.Single(pc.Results, result => result.Outcome == CommandOutcome.Done);
        Assert.Equal(199, pc.Results.Count(result => result.Outcome == CommandOutcome.Duplicate));
    }

    // ------------------------------------------- criterion 3: fixed calls, no text of the server is run

    [Fact]
    public void P2_21_C3_the_power_control_takes_one_of_two_fixed_actions_and_no_text()
    {
        var method = Assert.Single(typeof(IPowerControl).GetMethods());

        Assert.Equal([typeof(PowerAction)], method.GetParameters().Select(parameter => parameter.ParameterType));
        Assert.Equal(["Restart", "ShutDown"], Enum.GetNames<PowerAction>());
    }

    [Theory]
    [InlineData("shutdown /r /t 0")]
    [InlineData("cmd.exe /c del C:\\*")]
    [InlineData("\"; Restart-Computer -Force; \"")]
    [InlineData("%COMSPEC%")]
    public async Task P2_21_C3_text_in_a_command_changes_nothing_of_what_is_done(string text)
    {
        await using var pc = new Pc();

        pc.Receive(HostCommandType.Message, text);
        Assert.Empty(pc.Power.Asked);
        // Shown as written, never read as anything else.
        Assert.Equal(text, pc.Agent.View().Message);

        pc.Receive(HostCommandType.Restart, text);
        pc.Receive(HostCommandType.Shutdown, text);

        Assert.Equal([PowerAction.Restart, PowerAction.ShutDown], pc.Power.Asked);
    }

    [Fact]
    public void P2_21_C3_windows_is_asked_in_one_place_with_constant_arguments()
    {
        var native = Path.Combine(Source, "ClientShell.Service", "WindowsNative.cs");
        var text = File.ReadAllText(native);

        // One import, and one method in front of it that takes only which of the two.
        Assert.Single(Regex.Matches(text, @"extern bool WTSShutdownSystem\(nint server, uint flags\)"));
        Assert.Contains(
            "static bool ShutDownComputer(bool restart) => WTSShutdownSystem(0, restart ? Reboot : PowerOff);", text);
        // WTS_WSD_REBOOT and WTS_WSD_POWEROFF of wtsapi32.h.
        Assert.Matches(@"const uint Reboot = 0x0*4;", text);
        Assert.Matches(@"const uint PowerOff = 0x0*8;", text);

        var callers = Sources("ClientShell.Service", "ClientShell.UI", "ClientShell.Ipc", "ClientShell.Core")
            .Where(file => file != native)
            .Where(file => Regex.IsMatch(File.ReadAllText(file), @"ShutDownComputer\(|WTSShutdownSystem\("))
            .Select(Path.GetFileName);
        Assert.Equal(["PowerControl.cs"], callers);

        var otherWays = new Regex(
            @"shutdown\.exe|Restart-Computer|Stop-Computer|ExitWindowsEx|InitiateSystemShutdown|InitiateShutdown|powershell|cmd\.exe");
        Assert.DoesNotContain(
            Sources("ClientShell.Service", "ClientShell.UI", "ClientShell.Ipc", "ClientShell.Core"),
            file => otherWays.IsMatch(File.ReadAllText(file)));
    }

    // ------------------------------------------------------------ criterion 4: in development it only logs

    [Theory]
    [InlineData("Restart")]
    [InlineData("ShutDown")]
    public void P2_21_C4_the_development_control_logs_and_that_is_all(string action)
    {
        var lines = new Lines<LoggedPowerControl>();

        var taken = new LoggedPowerControl(lines).TryStart(Enum.Parse<PowerAction>(action));

        Assert.True(taken);
        Assert.Contains(action, Assert.Single(lines.Written), StringComparison.Ordinal);
    }

    [Fact]
    public void P2_21_C4_the_real_control_is_left_out_of_debug_and_needs_the_installed_service()
    {
        var control = File.ReadAllText(Path.Combine(Source, "ClientShell.Service", "PowerControl.cs"));
        var program = File.ReadAllText(Path.Combine(Source, "ClientShell.Service", "Program.cs"));
        var native = File.ReadAllText(Path.Combine(Source, "ClientShell.Service", "WindowsNative.cs"));

        Assert.Matches(@"(?s)#if !DEBUG\b(?:(?!#endif).)*class WindowsPowerControl", control);
        Assert.Matches(@"(?s)#if !DEBUG\b(?:(?!#endif).)*WTSShutdownSystem(?:(?!#endif).)*#endif", native);
        // The call itself asks again whether this is the installed service.
        Assert.Matches(
            @"TryStart\(PowerAction action\) =>\s*WindowsServiceHelpers\.IsWindowsService\(\)\s*&& WindowsNative\.ShutDownComputer",
            control);
        // Registered once, only when not Debug and only as a service.
        Assert.Single(Regex.Matches(program, "WindowsPowerControl>"));
        Assert.Matches(
            @"#else\s+if \(WindowsServiceHelpers\.IsWindowsService\(\)\)\s*\{\s*builder\.Services\.AddSingleton<IPowerControl, WindowsPowerControl>",
            program);
        Assert.Matches(@"#if DEBUG\s+builder\.Services\.AddSingleton<IPowerControl, LoggedPowerControl>\(\);\s+#else", program);
    }

#if DEBUG
    [Fact]
    public void P2_21_C4_a_debug_build_holds_no_way_to_restart_or_shut_down()
    {
        var types = typeof(IPowerControl).Assembly.GetTypes();

        Assert.Equal(
            [typeof(LoggedPowerControl)],
            types.Where(type => type.IsClass && typeof(IPowerControl).IsAssignableFrom(type)));
        var imports = types
            .SelectMany(type => type.GetMethods(
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly))
            .Where(method => method.Attributes.HasFlag(MethodAttributes.PinvokeImpl))
            .Select(method => method.GetCustomAttribute<DllImportAttribute>()?.EntryPoint ?? method.Name)
            .ToList();
        Assert.Contains("WTSQueryUserToken", imports);
        Assert.DoesNotContain("WTSShutdownSystem", imports);
    }
#endif

    // ------------------------------------- criterion 5: a message on an idle PC leaves by itself (60 s)

    [Theory]
    [InlineData("sign-in screen")]
    [InlineData("lock off")]
    [InlineData("staff locked")]
    [InlineData("server lost")]
    public async Task P2_21_C5_a_message_on_an_idle_PC_leaves_the_screen_after_a_minute_untouched(string state)
    {
        await using var pc = new Pc(lockByDefault: state != "lock off");
        pc.Seat(null, staffLocked: state == "staff locked");
        pc.Receive(HostCommandType.Message, "Closing soon");
        if (state == "server lost")
        {
            pc.Agent.Disconnected();
        }

        pc.Clock.Pass(59.9);
        await pc.Poll();
        Assert.Equal("Closing soon", pc.Window.Message);

        pc.Clock.Pass(0.1);
        await pc.Poll();
        Assert.Null(pc.Window.Message);
        Assert.Null(pc.Window.MessageId);
    }

    [Fact]
    public async Task P2_21_C5_each_new_message_has_its_own_minute()
    {
        await using var pc = new Pc();

        pc.Receive(HostCommandType.Message, "first");
        pc.Clock.Pass(50);
        pc.Receive(HostCommandType.Message, "second");
        pc.Clock.Pass(50);

        Assert.Equal("second", pc.Agent.View().Message);
        pc.Clock.Pass(10);
        Assert.Null(pc.Agent.View().Message);
    }

    [Fact]
    public async Task P2_21_C5_a_message_to_someone_playing_does_not_leave_by_itself()
    {
        await using var pc = new Pc();
        pc.Seat(Guid.NewGuid());
        pc.Receive(HostCommandType.Message, "Ten minutes left");

        for (var i = 0; i < 360; i++)
        {
            pc.Clock.Pass(10);
            pc.Agent.Contact();
        }
        await pc.Poll();

        Assert.Equal("Ten minutes left", pc.Window.Message);
    }

    [Fact]
    public async Task P2_21_C5_a_message_for_an_idle_PC_is_not_left_for_whoever_signs_in()
    {
        await using var pc = new Pc();
        pc.Receive(HostCommandType.Message, "for nobody in particular");

        pc.Seat(Guid.NewGuid());
        await pc.Poll();

        Assert.Null(pc.Window.Message);
    }

    // ------------------------------------------- criteria 5 and 6 in the real window, which is not shown

    [Fact]
    public async Task P2_21_C5_C6_the_window_comes_forward_with_a_message_and_goes_back_when_it_leaves()
    {
        // Lock off: this window never covers anything, and it is never shown.
        await using var pc = new Pc(lockByDefault: false);
        pc.Seat(null);

        OnWindowThread(() =>
        {
            var window = new MainWindow(pc.Client, startedByService: false, lockOn: false)
            {
                WindowState = WindowState.Minimized,
            };
            var model = (ShellModel)typeof(MainWindow)
                .GetField("_model", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(window)!;
            void Poll() => Pump(model.PollAsync(CancellationToken.None));

            Poll();
            Assert.Equal(Visibility.Collapsed, window.MessagePanel.Visibility);
            Assert.False(window.Topmost);

            pc.Receive(HostCommandType.Message, "Closing soon");
            Poll();
            Assert.Equal(Visibility.Visible, window.MessagePanel.Visibility);
            Assert.Equal("Closing soon", window.MessageText.Text);
            Assert.True(window.Topmost);
            Assert.Equal(WindowState.Normal, window.WindowState);

            pc.Clock.Pass(60);
            Poll();
            Assert.Equal(Visibility.Collapsed, window.MessagePanel.Visibility);
            Assert.False(window.Topmost);
            Assert.Equal(WindowState.Minimized, window.WindowState);
        });
    }

    // ------------------------------------------------- criterion 6: in front of a full-screen program

    [Theory]
    [InlineData(WindowState.Minimized)]
    [InlineData(WindowState.Normal)]
    [InlineData(WindowState.Maximized)]
    public void P2_21_C6_a_message_puts_the_window_on_top_and_afterwards_it_is_as_it_was(WindowState before) =>
        OnWindowThread(() =>
        {
            var window = new Window { WindowState = before };
            var cover = new ScreenCover(window, new System.Windows.Controls.Grid());

            cover.Front(Guid.NewGuid());
            Assert.True(window.Topmost);
            Assert.NotEqual(WindowState.Minimized, window.WindowState);
            // A second message before the first is closed does not become what is gone back to.
            cover.Front(Guid.NewGuid());

            cover.Front(null);
            Assert.False(window.Topmost);
            Assert.Equal(before, window.WindowState);
        });

    [Fact]
    public void P2_21_C6_a_window_pushed_back_while_the_message_is_there_comes_forward_again() =>
        OnWindowThread(() =>
        {
            var window = new Window();
            var cover = new ScreenCover(window, new System.Windows.Controls.Grid());
            var message = Guid.NewGuid();
            cover.Front(message);

            window.Topmost = false;
            window.WindowState = WindowState.Minimized;
            cover.Front(message);

            Assert.True(window.Topmost);
            Assert.Equal(WindowState.Normal, window.WindowState);
        });

    [Fact]
    public void P2_21_C6_closing_a_message_never_takes_a_covering_window_off_the_top() =>
        OnWindowThread(() =>
        {
            var window = new Window();
            var cover = new ScreenCover(window, new System.Windows.Controls.Grid());
            var message = Guid.NewGuid();

            cover.Set(true);
            cover.Front(message);
            cover.Front(null);
            Assert.True(window.Topmost);

            // Uncovered with a message still there: still on top, and ordinary once it is closed.
            cover.Set(false);
            cover.Front(message);
            Assert.True(window.Topmost);
            cover.Front(null);
            Assert.False(window.Topmost);
        });

    // ---------------------------------------------------------------- helpers

    private static readonly string Source = Path.Combine(RepositoryRoot(), "apps", "client-shell", "src");

    private static string RepositoryRoot()
    {
        var folder = new DirectoryInfo(AppContext.BaseDirectory);
        while (!File.Exists(Path.Combine(folder!.FullName, "global.json")))
        {
            folder = folder.Parent;
        }
        return folder.FullName;
    }

    private static IEnumerable<string> Sources(params string[] projects) => projects
        .SelectMany(project => Directory.EnumerateFiles(Path.Combine(Source, project), "*.cs", SearchOption.AllDirectories))
        .Where(file => !Path.GetRelativePath(Source, file).Split(Path.DirectorySeparatorChar).Any(part => part is "bin" or "obj"));

    private static IEnumerable<string> Sources(string project) => Sources([project]);

    private static void OnWindowThread(Action test)
    {
        Exception? failed = null;
        var thread = new Thread(() =>
        {
            SynchronizationContext.SetSynchronizationContext(
                new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher));
            try
            {
                test();
            }
#pragma warning disable CA1031 // Handed to the test's own thread.
            catch (Exception error)
            {
                failed = error;
            }
#pragma warning restore CA1031
            Dispatcher.CurrentDispatcher.InvokeShutdown();
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.IsBackground = true;
        thread.Start();
        Assert.True(thread.Join(TimeSpan.FromSeconds(60)), "The window's thread did not finish.");
        Assert.True(failed is null, failed?.ToString());
    }

    // Runs the window's messages until the task is done.
    private static void Pump(Task task)
    {
        var frame = new DispatcherFrame();
        task.ContinueWith(_ => frame.Continue = false, TaskScheduler.Default);
        Dispatcher.PushFrame(frame);
        task.GetAwaiter().GetResult();
    }

    /// <summary>The service's agent and pipe, with a made-up power control and clock.</summary>
    private sealed class Pc : IAsyncDisposable
    {
        private readonly PipeServer _server;

        public Pc(bool lockByDefault = true)
        {
            var name = "club-p221-" + Guid.NewGuid().ToString("N");
            Agent = new ClientAgent(
                new ClientStateMachine(lockByDefault, Clock),
                (_, _) => Task.CompletedTask,
                NullLogger.Instance,
                Clock,
                (id, outcome) =>
                {
                    Results.Enqueue((id, outcome));
                    return Task.CompletedTask;
                },
                Power);
            _server = new PipeServer(new PipeServerOptions
            {
                PipeName = name,
                ServiceAccount = Me,
                ClientAccount = Me,
                CallerCheck = new Anyone(),
                Handler = new PipeCommandHandler(new ClientRuntime(Agent, (_, _, _) => Task.CompletedTask)).HandleAsync,
            });
            _server.Start();
            Client = new PipeClient(new PipeClientOptions { PipeName = name, ExpectedServiceAccount = Me });
            Window = new ShellModel(Client.RequestAsync, startedByService: false, Clock);
            Agent.Connected();
        }

        public Clock Clock { get; } = new();

        public Power Power { get; } = new();

        public ConcurrentQueue<(Guid Id, CommandOutcome Outcome)> Results { get; } = new();

        public ClientAgent Agent { get; }

        public PipeClient Client { get; }

        public ShellModel Window { get; }

        public void Receive(HostCommandType type, string? message = null, int life = 30, Guid? id = null) =>
            Agent.CommandReceived(new HostCommandData
            {
                CommandId = id ?? Guid.NewGuid(),
                Command = type,
                Message = message,
                ExpiresInSeconds = life,
            });

        public void Seat(Guid? session, bool staffLocked = false) => Agent.SeatChanged(new HostSeatStateData
        {
            ServerTime = DateTimeOffset.UnixEpoch,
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
        });

        public Task Poll() => Window.PollAsync(Token);

        public ValueTask DisposeAsync() => _server.DisposeAsync();
    }

    private sealed class Anyone : IPipeCallerCheck
    {
        public PipeRefusal? CheckConnection(System.IO.Pipes.NamedPipeServerStream pipe) => null;

        public PipeRefusal? Check(System.IO.Pipes.NamedPipeServerStream pipe, string? nonce) => null;
    }

    private sealed class Power : IPowerControl
    {
        private readonly ConcurrentQueue<PowerAction> _asked = new();

        public IReadOnlyList<PowerAction> Asked => [.. _asked];

        public bool Takes { get; set; } = true;

        public bool TryStart(PowerAction action)
        {
            _asked.Enqueue(action);
            return Takes;
        }
    }

    private sealed class Lines<T> : ILogger<T>
    {
        public List<string> Written { get; } = [];

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter) => Written.Add(formatter(state, exception));
    }

    private sealed class Clock : TimeProvider
    {
        private long _ticks = 1_000_000;

        public DateTimeOffset WallClock { get; set; } = DateTimeOffset.UnixEpoch;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => Interlocked.Read(ref _ticks);

        public override DateTimeOffset GetUtcNow() => WallClock;

        public void Pass(double seconds) => Interlocked.Add(ref _ticks, (long)(seconds * TimeSpan.TicksPerSecond));
    }
}
