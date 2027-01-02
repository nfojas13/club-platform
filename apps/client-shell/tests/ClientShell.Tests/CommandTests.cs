using System.Text.RegularExpressions;
using System.Windows;
using ClientShell.Core;
using ClientShell.Ipc;
using ClientShell.Service;
using ClientShell.UI;
using Club.Contracts;
using Microsoft.Extensions.Logging;
using Xunit;

namespace ClientShell.Tests;

/// <summary>
/// P2-21. No test here, or anywhere, may reach the real restart or shut down: only made-up power controls.
/// </summary>
public class CommandTests
{
    private readonly Clock _clock = new();
    private readonly Power _power = new();
    private readonly Lines _log = new();
    private readonly List<(Guid Id, CommandOutcome Outcome)> _results = [];

    private ClientAgent Agent(Func<Guid, CommandOutcome, Task>? report = null) => new(
        new ClientStateMachine(true, _clock),
        (_, _) => Task.CompletedTask,
        _log,
        _clock,
        report ?? ((id, outcome) =>
        {
            _results.Add((id, outcome));
            return Task.CompletedTask;
        }),
        _power);

    private static HostCommandData Command(
        HostCommandType type, string? message = null, int expires = 30, Guid? id = null) => new()
        {
            CommandId = id ?? Guid.NewGuid(),
            Command = type,
            Message = message,
            ExpiresInSeconds = expires,
        };

    [Theory]
    [InlineData(HostCommandType.Restart, "Restart")]
    [InlineData(HostCommandType.Shutdown, "ShutDown")]
    public void A_command_is_carried_out_once_and_a_repeat_is_reported(HostCommandType type, string action)
    {
        var agent = Agent();
        var command = Command(type, message: "shutdown /s");

        agent.CommandReceived(command);
        agent.CommandReceived(command);

        Assert.Equal([action], _power.Asked.Select(a => a.ToString()));
        Assert.Equal(
            [(command.CommandId, CommandOutcome.Done), (command.CommandId, CommandOutcome.Duplicate)], _results);
    }

    [Theory]
    [InlineData(HostCommandType.Restart, 0)]
    [InlineData(HostCommandType.Shutdown, -5)]
    [InlineData(HostCommandType.Message, 0)]
    public void An_expired_command_does_nothing_and_is_reported(HostCommandType type, int expires)
    {
        var agent = Agent();

        agent.CommandReceived(Command(type, "Hello", expires));

        Assert.Empty(_power.Asked);
        Assert.Null(agent.View().Message);
        Assert.Equal(CommandOutcome.Expired, Assert.Single(_results).Outcome);
    }

    [Fact]
    public void A_call_Windows_refuses_or_that_throws_is_reported_as_failed()
    {
        var agent = Agent();

        _power.Takes = false;
        agent.CommandReceived(Command(HostCommandType.Restart));
        _power.Error = new InvalidOperationException("made up");
        agent.CommandReceived(Command(HostCommandType.Shutdown));
        agent.CommandReceived(Command(HostCommandType.Message, message: ""));

        Assert.All(_results, result => Assert.Equal(CommandOutcome.Failed, result.Outcome));
        Assert.Equal(3, _results.Count);
    }

    [Fact]
    public void A_result_that_cannot_be_sent_stops_nothing()
    {
        var agent = Agent((_, _) => throw new HttpRequestException("made up"));

        agent.CommandReceived(Command(HostCommandType.Message, "Hello"));

        Assert.Equal("Hello", agent.View().Message);
    }

    [Fact]
    public void Only_the_last_ids_are_remembered()
    {
        var agent = Agent();
        var first = Command(HostCommandType.Message, "first");
        agent.CommandReceived(first);
        for (var i = 0; i < 256; i++)
        {
            agent.CommandReceived(Command(HostCommandType.Message, "next"));
        }

        agent.CommandReceived(first);

        Assert.Equal(CommandOutcome.Done, _results[^1].Outcome);
    }

    [Fact]
    public void A_message_on_an_idle_PC_leaves_after_a_minute_and_the_log_never_holds_its_text()
    {
        var agent = Agent();
        agent.CommandReceived(Command(HostCommandType.Message, "not-for-the-log"));

        _clock.Pass(59);
        Assert.Equal("not-for-the-log", agent.View().Message);
        _clock.Pass(1);
        Assert.Null(agent.View().Message);

        Assert.NotEmpty(_log.Written);
        Assert.DoesNotContain(_log.Written, line => line.Contains("not-for-the-log", StringComparison.Ordinal));
    }

    [Fact]
    public void A_message_during_a_session_stays()
    {
        var agent = Agent();
        agent.Connected();
        agent.Contact();
        agent.SeatChanged(new HostSeatStateData
        {
            ServerTime = DateTimeOffset.UnixEpoch,
            Session = new SeatSession
            {
                SessionId = Guid.NewGuid(),
                CustomerKind = CustomerKind.Member,
                DisplayName = "Juan",
                StartedAt = DateTimeOffset.UnixEpoch,
            },
            StaffLocked = false,
            Maintenance = false,
        });
        agent.CommandReceived(Command(HostCommandType.Message, "Hello"));

        Assert.NotNull(agent.View().SessionId);
        // Well past the idle minute, with the server still heard.
        for (var i = 0; i < 60; i++)
        {
            _clock.Pass(10);
            agent.Contact();
        }

        Assert.Equal("Hello", agent.View().Message);
    }

    [Theory]
    [InlineData("restart")]
    [InlineData("shutdown")]
    [InlineData("message")]
    public async Task The_window_cannot_ask_for_any_command(string type)
    {
        var agent = Agent();
        var handler = new PipeCommandHandler(new ClientRuntime(agent, (_, _, _) => Task.CompletedTask));

        var answer = await handler.HandleAsync(
            new PipeMessage { V = 1, Type = type, Id = Guid.NewGuid() }, TestContext.Current.CancellationToken);

        Assert.NotEqual(PipeOutcome.Ok, answer.Outcome);
        Assert.Empty(_power.Asked);
        Assert.Null(agent.View().Message);
    }

    // The window is never shown: nothing appears on the screen of whoever runs the tests.
    [Theory]
    [InlineData(WindowState.Minimized)]
    [InlineData(WindowState.Normal)]
    public void A_message_brings_the_window_to_the_front_and_it_is_put_back_afterwards(WindowState before)
    {
        Exception? failed = null;
        var thread = new Thread(() =>
        {
            try
            {
                var window = new Window { WindowState = before };
                var cover = new ScreenCover(window, new FrameworkElement());
                cover.Front(null);
                Assert.False(window.Topmost);

                var message = Guid.NewGuid();
                cover.Front(message);
                cover.Front(message);
                Assert.True(window.Topmost);
                Assert.Equal(WindowState.Normal, window.WindowState);

                cover.Front(null);
                Assert.False(window.Topmost);
                Assert.Equal(before, window.WindowState);
            }
#pragma warning disable CA1031 // Handed to the test's own thread.
            catch (Exception error)
            {
                failed = error;
            }
#pragma warning restore CA1031
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join();

        Assert.Null(failed);
    }

    // The real restart and shut down stay where a review looks for them.
    [Fact]
    public void Only_two_files_know_the_shut_down_call_and_only_the_program_registers_the_real_control()
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (!File.Exists(Path.Combine(root!.FullName, "global.json")))
        {
            root = root.Parent;
        }
        var sources = Directory
            .EnumerateFiles(Path.Combine(root.FullName, "apps", "client-shell", "src"), "*.cs", SearchOption.AllDirectories)
            .Where(file => !file.Contains($"{Path.DirectorySeparatorChar}obj{Path.DirectorySeparatorChar}"))
            .Select(file => (Name: Path.GetFileName(file), Text: File.ReadAllText(file)))
            .ToList();
        List<string> Files(string pattern) => [.. sources
            .Where(source => Regex.IsMatch(source.Text, pattern))
            .Select(source => source.Name)
            .Order(StringComparer.Ordinal)];

        // By name, so that a method group counts as much as a call.
        Assert.Equal(["PowerControl.cs", "WindowsNative.cs"], Files(@"\b(ShutDownComputer|WTSShutdownSystem)\b"));
        const string made = @"new WindowsPowerControl\b|,\s*WindowsPowerControl\s*>|Add\w*<WindowsPowerControl>|typeof\(WindowsPowerControl\)";
        Assert.Equal(["Program.cs"], Files(made));
        var program = sources.Single(source => source.Name == "Program.cs").Text;
        Assert.Single(Regex.Matches(program, made));
        // After #else of the DEBUG switch, before its #endif, and behind the service check.
        Assert.Matches(
            @"#if DEBUG\r?\n(?:(?!#endif).)*?\r?\n#else\r?\nif \(WindowsServiceHelpers\.IsWindowsService\(\)\)\r?\n\{\r?\n"
            + @"    builder\.Services\.AddSingleton<IPowerControl, WindowsPowerControl>\(\);\r?\n\}",
            program);
    }

    private sealed class Power : IPowerControl
    {
        public List<PowerAction> Asked { get; } = [];

        public bool Takes { get; set; } = true;

        public Exception? Error { get; set; }

        public bool TryStart(PowerAction action)
        {
            Asked.Add(action);
            return Error is null ? Takes : throw Error;
        }
    }

    private sealed class Lines : ILogger
    {
        public List<string> Written { get; } = [];

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter) => Written.Add(formatter(state, exception) + exception);
    }

    private sealed class Clock : TimeProvider
    {
        private long _ticks = 1_000_000;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => _ticks;

        public void Pass(int seconds) => _ticks += seconds * TimeSpan.TicksPerSecond;
    }
}
