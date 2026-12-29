// Acceptance tests for P2-18 "Service starts and watches the window; secured pipe", written from
// docs/architecture/13-phase-2-tasks.md and ADRs 0008 and 0026. Rule 10: every limit is enforced by
// the service, not by the window. Nothing here installs a service, needs LocalSystem or changes
// anything in Windows. The only programs started are this build's own service, sort.exe (it waits for
// input that never comes, so it stands in for a window) and PowerShell as a real pipe caller.
using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using ClientShell.Core;
using ClientShell.Ipc;
using ClientShell.Service;
using Microsoft.Extensions.Logging;
using Xunit;

namespace ClientShell.Tests.Acceptance;

public class WindowServiceAcceptanceTests
{
    private const string Guest = "S-1-5-21-1111111111-2222222222-3333333333-1001";

    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;
    private static readonly string StandInWindow = Path.Combine(Environment.SystemDirectory, "sort.exe");

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static string NewName() => "club-accept-p218-" + Guid.NewGuid().ToString("N");

    private static string FakeNonce => new('A', 64);

    // ---- Criterion 4: development without LocalSystem, only in Debug builds ----

    [Fact]
    public async Task P2_18_only_a_Debug_service_starts_a_window_named_by_a_setting()
    {
        var name = NewName();
        using var service = new Service($"--Pipe:Name={name}", $"--Window:Program={StandInWindow}");
#if DEBUG
        await service.WaitForLog("Started the window");
        Assert.Single(service.Windows());
#else
        Assert.NotEqual(0, await service.ExitCode());
        Assert.DoesNotContain("Listening on pipe", service.Log);
        Assert.DoesNotContain("Started the window", service.Log);
#endif
    }

    [Fact]
    public void P2_18_the_development_way_of_starting_a_window_exists_only_in_a_Debug_build()
    {
        var type = typeof(ServiceSettings).Assembly.GetType("ClientShell.Service.DevelopmentSessions");
#if DEBUG
        Assert.NotNull(type);
#else
        Assert.Null(type);
#endif
    }

    // ---- Criterion 1: the guest account's session only, and again within 5 s ----

    [Fact]
    public async Task P2_18_a_service_without_LocalSystem_starts_no_window_for_another_account_and_keeps_running()
    {
        var name = NewName();
        using var service = new Service($"--Pipe:Name={name}", $"--Pipe:ClientSid={Guest}");
        await service.WaitForLog("The Windows sessions could not be read: Windows error 1314");
        await Task.Delay(TimeSpan.FromSeconds(3), Token); // Three more ticks.

        Assert.True(service.Running);
        Assert.DoesNotContain("Started the window", service.Log);
        Assert.Equal(1, service.Count("sessions could not be read"));
        // This account is not the guest: it is not answered.
        Assert.Equal(ServiceLinkState.Rejected, await Ping(name, null));
        await service.WaitForLog("OtherUser");
    }

    [Fact]
    public void P2_18_starting_in_a_session_needs_LocalSystem_and_does_not_fall_back_to_this_account()
    {
        var sessions = new WindowsSessions();
        using var own = Process.GetCurrentProcess();
        var spec = new LaunchSpec(StandInWindow, new Dictionary<string, string>());

        Assert.ThrowsAny<Exception>(() => sessions.Sessions());
        Assert.ThrowsAny<Exception>(() => sessions.Start(own.SessionId, Me, spec));
    }

    // What the LocalSystem service does with a session's token, run here with this process's own token.
    [Fact]
    public async Task P2_18_the_account_and_administrator_rights_of_a_token_are_read_and_a_window_is_started_with_it()
    {
        using var identity = WindowsIdentity.GetCurrent(TokenAccessLevels.MaximumAllowed);
        var token = new KernelHandle(identity.AccessToken.DangerousGetHandle());
        try
        {
            var identify = typeof(WindowsSessions).GetMethod("Identify", BindingFlags.NonPublic | BindingFlags.Static)!;
            var session = (GuestSession)identify.Invoke(null, [7, token])!;
            Assert.Equal(7, session.Id);
            Assert.Equal(Me, session.User);
            Assert.Equal(new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator), session.Administrator);

            var environment = WindowsNative.EnvironmentOf(token);
            Assert.Equal(Environment.GetEnvironmentVariable("SystemRoot"), environment["SystemRoot"], ignoreCase: true);
            Assert.True(environment.ContainsKey("USERPROFILE"));

            var folder = Directory.CreateTempSubdirectory("club-p218-");
            try
            {
                var output = Path.Combine(folder.FullName, "set.txt");
                environment["DOTNET_STARTUP_HOOKS"] = "AAAA.dll";
                var spec = new LaunchSpec(
                    Path.Combine(Environment.SystemDirectory, "cmd.exe"),
                    new Dictionary<string, string> { [ChildEnvironment.NonceVariable] = FakeNonce },
                    $"/d /c set > \"{output}\"");
                using (var process = WindowsNative.Start(token, spec, environment))
                {
                    await WaitFor(() => process.HasExited, TimeSpan.FromSeconds(30));
                }
                var lines = await File.ReadAllLinesAsync(output, Token);
                Assert.Contains("CLUBSHELL_LAUNCH_NONCE=" + FakeNonce, lines);
                Assert.DoesNotContain(lines, l => l.StartsWith("DOTNET_", StringComparison.OrdinalIgnoreCase));
            }
            finally
            {
                folder.Delete(recursive: true);
            }
        }
        finally
        {
            token.SetHandleAsInvalid(); // The identity owns it.
            token.Dispose();
        }
    }

#if DEBUG
    [Theory]
    [InlineData(0)] // Ends as soon as it was started: the worst case, the start limit still applies.
    [InlineData(1500)]
    [InlineData(4000)]
    public async Task P2_18_the_running_service_starts_an_ended_window_again_within_5_seconds(int ranMilliseconds)
    {
        using var service = new Service($"--Pipe:Name={NewName()}", $"--Window:Program={StandInWindow}");
        await service.WaitForLog("Started the window");
        var first = Assert.Single(service.Windows());
        await Task.Delay(ranMilliseconds, Token);

        using (var process = Process.GetProcessById(first))
        {
            process.Kill();
        }
        var since = Stopwatch.StartNew();
        await WaitFor(() => service.Windows().Any(id => id != first), TimeSpan.FromSeconds(15));

        TestContext.Current.TestOutputHelper?.WriteLine($"Started again after {since.ElapsedMilliseconds} ms.");
        Assert.True(since.Elapsed < TimeSpan.FromSeconds(5), $"Started again after {since.Elapsed}.");
        await Task.Delay(TimeSpan.FromSeconds(4), Token);
        Assert.Single(service.Windows()); // One window, not one per tick.
    }

    [Fact]
    public async Task P2_18_the_running_service_refuses_this_program_although_it_is_the_same_account()
    {
        var name = NewName();
        using var service = new Service($"--Pipe:Name={name}", $"--Window:Program={StandInWindow}");
        await service.WaitForLog("Started the window");
        await service.WaitForLog("Listening on pipe");

        for (var i = 0; i < 5; i++)
        {
            Assert.Equal(ServiceLinkState.Rejected, await Ping(name, FakeNonce));
        }
        await service.WaitForLog("NotTheWindow");
        await Task.Delay(500, Token);

        Assert.Equal(1, service.Count("Dropped a pipe connection"));
        Assert.DoesNotContain(FakeNonce, service.Log);
    }

    [Fact]
    public async Task P2_18_a_stop_of_the_service_on_purpose_closes_the_window() // ADR 0026
    {
        var name = NewName();
        var settings = new ServiceSettings(
            new PipeServerOptions { PipeName = name, ServiceAccount = Me, ClientAccount = Me },
            null,
            TimeSpan.FromSeconds(30),
            Window: new WindowSettings(StandInWindow, Development: true));
        var before = Children(Environment.ProcessId, "sort");
        using var supervision = new WindowSupervisionService(settings, new Quiet<WindowSupervisionService>());
        await supervision.StartAsync(Token);
        Process? window = null;
        try
        {
            await WaitFor(
                () => Children(Environment.ProcessId, "sort").Except(before).Any(), TimeSpan.FromSeconds(10));
            window = Process.GetProcessById(Children(Environment.ProcessId, "sort").Except(before).Single());

            await supervision.StopAsync(Token);

            Assert.True(window.WaitForExit(5000));
            await Task.Delay(TimeSpan.FromSeconds(5), Token);
            Assert.Empty(Children(Environment.ProcessId, "sort").Except(before));
        }
        finally
        {
            await supervision.StopAsync(Token);
            window?.Dispose();
        }
    }
#endif

    // ---- Criterion 2: per-launch nonce, caller process check, fixed command list ----

    // A real second process, started as the window is, names itself to Windows and sends the nonce
    // it was given in its environment.
    [Fact]
    public async Task P2_18_a_real_started_process_is_answered_with_its_nonce_and_a_copy_of_the_nonce_elsewhere_is_not()
    {
        var name = NewName();
        var folder = Directory.CreateTempSubdirectory("club-p218-");
        var output = Path.Combine(folder.FullName, "answer.txt");
        var script = Path.Combine(folder.FullName, "window.ps1");
        await File.WriteAllTextAsync(
            script,
            $$"""
            $p = [IO.Pipes.NamedPipeClientStream]::new('.', '{{name}}', [IO.Pipes.PipeDirection]::InOut,
                [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification)
            $p.Connect(20000)
            $n = $env:CLUBSHELL_LAUNCH_NONCE
            $b = [Text.Encoding]::UTF8.GetBytes('{"v":1,"type":"ping","id":"' + [guid]::NewGuid() + '","nonce":"' + $n + '"}')
            $p.Write([BitConverter]::GetBytes([int]$b.Length), 0, 4)
            $p.Write($b, 0, $b.Length)
            $r = [byte[]]::new(4100)
            $c = 0
            do { $read = $p.Read($r, $c, 4100 - $c); $c += $read }
            while ($read -gt 0 -and ($c -lt 4 -or $c -lt 4 + [BitConverter]::ToInt32($r, 0)))
            $answer = if ($c -gt 4) { [Text.Encoding]::UTF8.GetString($r, 4, $c - 4) } else { '' }
            [IO.File]::WriteAllText('{{output}}.part', $n + "`n" + $answer)
            $p.Dispose()
            [IO.File]::Move('{{output}}.part', '{{output}}')
            [Threading.Thread]::Sleep(60000)
            """,
            Token);
        var program = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
        var system = new RealChild($"-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File \"{script}\"");
        var supervisor = new WindowSupervisor(
            system, Me, program, WindowsNative.ClientProcessId, TimeProvider.System, new Quiet<WindowSupervisor>());
        var refusals = new ConcurrentQueue<PipeRefusal>();
        await using var server = new PipeServer(
            new PipeServerOptions { PipeName = name, ServiceAccount = Me, ClientAccount = Me, CallerCheck = supervisor },
            refusals.Enqueue);
        try
        {
            server.Start();
            supervisor.Tick();
            await WaitFor(() => File.Exists(output), TimeSpan.FromSeconds(60));
            var lines = await File.ReadAllTextAsync(output, Token);
            var nonce = lines.Split('\n')[0];

            Assert.Equal(64, nonce.Length);
            Assert.Contains("\"type\":\"pong\"", lines);
            Assert.DoesNotContain(nonce, lines.Split('\n', 2)[1]); // Never in an answer.
            Assert.Empty(refusals);

            // The same secret, sent by a process the service did not start.
            Assert.Equal(ServiceLinkState.Rejected, await Ping(name, nonce));
            Assert.Equal([PipeRefusal.NotTheWindow], refusals);
        }
        finally
        {
            supervisor.Stop();
            folder.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task P2_18_each_window_is_answered_only_with_its_own_nonce()
    {
        var system = new TwoSessions();
        var caller = 0;
        var supervisor = new WindowSupervisor(
            system, Me, StandInWindow, _ => caller, TimeProvider.System, new Quiet<WindowSupervisor>());
        supervisor.Tick();
        Assert.Equal(2, system.Nonces.Count);
        using var pipe = new NamedPipeServerStream(NewName());

        caller = 1001;
        Assert.Null(supervisor.Check(pipe, system.Nonces[1]));
        Assert.Equal(PipeRefusal.BadNonce, supervisor.Check(pipe, system.Nonces[2]));
        Assert.Equal(PipeRefusal.BadNonce, supervisor.Check(pipe, system.Nonces[1].ToLowerInvariant()));
        Assert.Equal(PipeRefusal.BadNonce, supervisor.Check(pipe, ""));
        caller = 1002;
        Assert.Null(supervisor.Check(pipe, system.Nonces[2]));
        supervisor.Stop();
        Assert.Equal(PipeRefusal.NotTheWindow, supervisor.Check(pipe, system.Nonces[2]));
        await Task.CompletedTask;
    }

    // Everything the window must not be able to ask for. None of these gets an answer, even from a
    // caller that passes the process and nonce check.
    public static TheoryData<string, PipeRefusal> Forbidden => new()
    {
        { """{"v":1,"type":"run","id":"ID","nonce":"NONCE"}""", PipeRefusal.UnknownType },
        { """{"v":1,"type":"shutdown","id":"ID","nonce":"NONCE"}""", PipeRefusal.UnknownType },
        { """{"v":1,"type":"unlock","id":"ID","nonce":"NONCE"}""", PipeRefusal.UnknownType },
        { """{"v":1,"type":"Ping","id":"ID","nonce":"NONCE"}""", PipeRefusal.UnknownType },
        { """{"v":1,"type":"pong","id":"ID","nonce":"NONCE"}""", PipeRefusal.UnknownType },
        { """{"v":1,"type":"ping","id":"ID","nonce":"NONCE","command":"calc.exe"}""", PipeRefusal.Malformed },
        { """{"v":1,"type":"ping","type":"run","id":"ID","nonce":"NONCE"}""", PipeRefusal.Malformed },
        { """{"v":1,"type":"ping","id":"ID","nonce":1}""", PipeRefusal.Malformed },
        { """{"v":1,"type":"ping","id":"ID","nonce":{"a":"b"}}""", PipeRefusal.Malformed },
        { """{"v":2,"type":"ping","id":"ID","nonce":"NONCE"}""", PipeRefusal.WrongVersion },
        { """{"v":1,"type":"ping","id":"ID"}""", PipeRefusal.BadNonce },
        { """{"v":1,"type":"ping","id":"ID","nonce":null}""", PipeRefusal.BadNonce },
        { """{"v":1,"type":"ping","id":"ID","nonce":"NONCEA"}""", PipeRefusal.BadNonce },
    };

    [Theory]
    [MemberData(nameof(Forbidden))]
    public async Task P2_18_the_pipe_refuses_everything_outside_the_fixed_command_list(string json, PipeRefusal expected)
    {
        var system = new TwoSessions();
        var supervisor = new WindowSupervisor(
            system, Me, StandInWindow, _ => 1001, TimeProvider.System, new Quiet<WindowSupervisor>());
        supervisor.Tick();
        var refusals = new ConcurrentQueue<PipeRefusal>();
        var name = NewName();
        await using var server = new PipeServer(
            new PipeServerOptions { PipeName = name, ServiceAccount = Me, ClientAccount = Me, CallerCheck = supervisor },
            refusals.Enqueue);
        server.Start();
        var good = """{"v":1,"type":"ping","id":"ID","nonce":"NONCE"}""";
        string Fill(string text) => text
            .Replace("ID", Guid.NewGuid().ToString(), StringComparison.Ordinal)
            .Replace("NONCE", system.Nonces[1], StringComparison.Ordinal);

        Assert.Null(await Exchange(name, Fill(json)));
        await WaitFor(() => !refusals.IsEmpty, TimeSpan.FromSeconds(10));
        Assert.Equal([expected], refusals);
        // The control: the listener still works, and the allowed command is answered.
        Assert.Contains("\"pong\"", await Exchange(name, Fill(good)));
    }

    [Fact]
    public async Task P2_18_the_window_does_not_give_its_nonce_to_a_pipe_of_another_account()
    {
        var name = NewName();
        await using var squatter = new NamedPipeServerStream(
            name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        // Waiting before the window connects, or it may be gone before the connection is accepted.
        var connected = squatter.WaitForConnectionAsync(Token);
        async Task<int> Receive()
        {
            await connected;
            return await squatter.ReadAsync(new byte[4096], Token);
        }
        var received = Receive();
        var client = new PipeClient(new PipeClientOptions
        {
            PipeName = name,
            ExpectedServiceAccount = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
            Nonce = FakeNonce,
        });

        Assert.Equal(ServiceLinkState.Untrusted, await client.PingAsync(Token));
        Assert.Equal(0, await received.WaitAsync(TimeSpan.FromSeconds(10), Token));
    }

    // ---- Criterion 3: keeps running while the name is taken; refusal warnings are rate limited ----

    [Fact]
    public async Task P2_18_a_foreign_program_holding_the_pipe_name_does_not_end_the_service()
    {
        var name = NewName();
        var squatter = new NamedPipeServerStream(name, PipeDirection.InOut, 1);
        try
        {
            using var service = new Service($"--Pipe:Name={name}");
            await service.WaitForLog("The pipe cannot be listened on");
            await Task.Delay(TimeSpan.FromSeconds(8), Token); // Several retries.

            Assert.True(service.Running);
            Assert.Equal(1, service.Count("The pipe cannot be listened on"));
            Assert.DoesNotContain("Listening on pipe", service.Log);

            await squatter.DisposeAsync();
            var since = Stopwatch.StartNew();
            await service.WaitForLog("Listening on pipe");
            Assert.True(since.Elapsed < TimeSpan.FromSeconds(10), $"Taken after {since.Elapsed}.");
            Assert.Equal(ServiceLinkState.Connected, await Ping(name, null));
        }
        finally
        {
            await squatter.DisposeAsync();
        }
    }

    [Fact]
    public async Task P2_18_many_refused_callers_leave_one_warning_of_each_kind()
    {
        var name = NewName();
        using var service = new Service($"--Pipe:Name={name}");
        await service.WaitForLog("Listening on pipe");

        for (var i = 0; i < 25; i++)
        {
            Assert.Null(await Exchange(name, "AAAA"));
            Assert.Null(await Exchange(name, $$"""{"v":1,"type":"run","id":"{{Guid.NewGuid()}}"}"""));
            Assert.Null(await Exchange(name, $$"""{"v":9,"type":"ping","id":"{{Guid.NewGuid()}}"}"""));
        }
        // Still serving, and nothing the callers sent is in the log.
        Assert.Equal(ServiceLinkState.Connected, await Ping(name, null));
        await Task.Delay(500, Token);

        Assert.Equal(1, service.Count("Dropped a pipe connection: Malformed"));
        Assert.Equal(1, service.Count("Dropped a pipe connection: UnknownType"));
        Assert.Equal(1, service.Count("Dropped a pipe connection: WrongVersion"));
        Assert.Equal(3, service.Count("Dropped a pipe connection"));
        Assert.DoesNotContain("AAAA", service.Log);
    }

    // ---- Helpers ----

    private static Task<ServiceLinkState> Ping(string name, string? nonce) =>
        new PipeClient(new PipeClientOptions
        {
            PipeName = name,
            ExpectedServiceAccount = Me,
            Nonce = nonce,
            Timeout = TimeSpan.FromSeconds(10),
        }).PingAsync(Token);

    /// <summary>One raw message, as any program could send it. Null if nothing is answered.</summary>
    private static async Task<string?> Exchange(string name, string json)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(Token);
        limit.CancelAfter(TimeSpan.FromSeconds(20));
        await using var pipe = new NamedPipeClientStream(
            ".", name, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification);
        await pipe.ConnectAsync(limit.Token);
        var body = Encoding.UTF8.GetBytes(json);
        var frame = new byte[4 + body.Length];
        BinaryPrimitives.WriteInt32LittleEndian(frame, body.Length);
        body.CopyTo(frame, 4);
        try
        {
            await pipe.WriteAsync(frame, limit.Token);
            var answer = await Framing.ReadAsync(pipe, limit.Token);
            return answer is null ? null : Encoding.UTF8.GetString(answer);
        }
        catch (IOException)
        {
            return null;
        }
    }

    private static async Task WaitFor(Func<bool> done, TimeSpan limit)
    {
        var waited = Stopwatch.StartNew();
        while (!done())
        {
            Assert.True(waited.Elapsed < limit, "Timed out.");
            await Task.Delay(25, Token);
        }
    }

    /// <summary>The running processes of that name that the given process started.</summary>
    private static List<int> Children(int parent, string processName)
    {
        var children = new List<int>();
        foreach (var process in Process.GetProcessesByName(processName))
        {
            using (process)
            {
                try
                {
                    var information = default(BasicInformation);
                    if (NtQueryInformationProcess(
                            process.Handle, 0, ref information, Marshal.SizeOf<BasicInformation>(), out _) == 0
                        && (int)information.InheritedFrom == parent
                        && !process.HasExited)
                    {
                        children.Add(process.Id);
                    }
                }
                catch (Exception error) when (error is System.ComponentModel.Win32Exception or InvalidOperationException)
                {
                    // Ended meanwhile, or another account's.
                }
            }
        }
        return children;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicInformation
    {
        public nint ExitStatus;
        public nint Peb;
        public nint Affinity;
        public nint Priority;
        public nint Id;
        public nint InheritedFrom;
    }

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(
        nint process, int kind, ref BasicInformation information, int size, out int written);

    private sealed class Service : IDisposable
    {
        private readonly Process _process;
        private readonly ConcurrentQueue<string> _output = new();

        public Service(params string[] arguments)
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
            // Settings on the developer's machine must not leak into the test.
            foreach (var key in start.Environment.Keys
                .Where(k => new[] { "Pipe__", "Server__", "Window__", "Lock__" }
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

        public int Count(string text) => _output.Count(line => line.Contains(text, StringComparison.Ordinal));

        public List<int> Windows() => Children(_process.Id, "sort");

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

        public void Dispose()
        {
            if (!_process.HasExited)
            {
                _process.Kill(entireProcessTree: true); // Its stand-in windows too.
                _process.WaitForExit(10000);
            }
            _process.Dispose();
        }
    }

    /// <summary>Stands in for a session of this account and really starts the program, with arguments.</summary>
    private sealed class RealChild(string arguments) : ISessionSystem
    {
        public IReadOnlyList<GuestSession> Sessions() => [new GuestSession(1, Me, false)];

        public IWindowProcess Start(int sessionId, SecurityIdentifier account, LaunchSpec spec) =>
            WindowsNative.Start(null, spec with { Arguments = arguments }, WindowsNative.OwnEnvironment());
    }

    private sealed class TwoSessions : ISessionSystem
    {
        public Dictionary<int, string> Nonces { get; } = [];

        public IReadOnlyList<GuestSession> Sessions() => [new GuestSession(1, Me, false), new GuestSession(2, Me, false)];

        public IWindowProcess Start(int sessionId, SecurityIdentifier account, LaunchSpec spec)
        {
            Nonces[sessionId] = spec.Variables[ChildEnvironment.NonceVariable];
            return new Fake(1000 + sessionId);
        }

        private sealed class Fake(int id) : IWindowProcess
        {
            public int Id => id;

            public bool HasExited { get; private set; }

            public void Kill() => HasExited = true;

            public void Dispose()
            {
            }
        }
    }

    private sealed class Quiet<T> : ILogger<T>
    {
        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => false;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
        }
    }
}
