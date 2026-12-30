// Acceptance tests for P2-19 (lock screen and sign-in screens), written from its criteria in
// docs/architecture/13-phase-2-tasks.md and ADRs 0008, 0024 and 0026.
// No window is made or shown and nothing covers a screen: the tests drive the window's model, a real
// named pipe of their own, the real command handler, agent and supervisor, and a made-up server.
using System.Collections;
using System.Globalization;
using System.IO.Pipes;
using System.Reflection;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Windows;
using System.Xml.Linq;
using ClientShell.Core;
using ClientShell.Ipc;
using ClientShell.Service;
using ClientShell.UI;
using Club.Contracts;
using Club.WindowsShared;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClientShell.Tests.Acceptance;

public class LockScreenAcceptanceTests
{
    private const string FakePassword = "aaaaaaaa-fake";
    private const string FakeNewPassword = "bbbbbbbb-fake";
    private const string Mac = "3c:7c:3f:1a:2b:4c";

    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static string NewName() => "club-accept-p219-" + Guid.NewGuid().ToString("N");

    private static readonly string Root = FindRoot();

    private static string FindRoot()
    {
        var folder = new DirectoryInfo(AppContext.BaseDirectory);
        while (!File.Exists(Path.Combine(folder!.FullName, "global.json")))
        {
            folder = folder.Parent;
        }
        return folder.FullName;
    }

    private static string UiFolder => Path.Combine(Root, "apps", "client-shell", "src", "ClientShell.UI");

    private static IEnumerable<string> UiSources(string pattern) => Directory
        .EnumerateFiles(UiFolder, pattern, SearchOption.AllDirectories)
        .Where(file => !Path.GetRelativePath(UiFolder, file).Split(Path.DirectorySeparatorChar)
            .Any(part => part is "bin" or "obj"));

    // ---- a PC: the real service parts, a real pipe, a made-up server and the window's model ----

    private sealed class Clock : TimeProvider
    {
        private long _ticks = 1_000_000;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => _ticks;

        public void Pass(double seconds) => _ticks += (long)(seconds * TimeSpan.TicksPerSecond);
    }

    private sealed class CallerCheck(bool atConnection = false, bool atRequest = false) : IPipeCallerCheck
    {
        public PipeRefusal? CheckConnection(NamedPipeServerStream pipe) =>
            atConnection ? PipeRefusal.NotTheWindow : null;

        public PipeRefusal? Check(NamedPipeServerStream pipe, string? nonce) =>
            atRequest ? PipeRefusal.BadNonce : null;
    }

    private sealed class Pc : IAsyncDisposable
    {
        private PipeServer? _server;

        public Pc(bool lockByDefault = true)
        {
            LockByDefault = lockByDefault;
            Name = NewName();
            StartService();
            Window = new ShellModel(
                new PipeClient(new PipeClientOptions { PipeName = Name, ExpectedServiceAccount = Me }).RequestAsync,
                startedByService: true,
                Clock);
        }

        private bool LockByDefault { get; }

        public string Name { get; }

        public Clock Clock { get; } = new();

        public ClientAgent Agent { get; private set; } = null!;

        public PipeCommandHandler Handler { get; private set; } = null!;

        public ShellModel Window { get; }

        public List<(string Path, object? Body)> Posts { get; } = [];

        public List<ClientLogoutRequest> Logouts { get; } = [];

        public Func<string, Exception?> Server { get; set; } = _ => null;

        /// <summary>A new process of the service: everything it knew is gone.</summary>
        public void StartService(IPipeCallerCheck? check = null)
        {
            ClientAgent? agent = null;
            agent = new ClientAgent(
                new ClientStateMachine(LockByDefault, Clock),
                (session, _) =>
                {
                    Logouts.Add(agent!.LogoutRequest(session));
                    return Task.CompletedTask;
                },
                NullLogger.Instance,
                Clock);
            Agent = agent;
            Handler = new PipeCommandHandler(new ClientRuntime(agent, (path, body, _) =>
            {
                Posts.Add((path, body));
                return Server(path) is { } refusal ? Task.FromException(refusal) : Task.CompletedTask;
            }));
            _server = new PipeServer(new PipeServerOptions
            {
                PipeName = Name,
                ServiceAccount = Me,
                ClientAccount = Me,
                CallerCheck = check ?? new CallerCheck(),
                Handler = Handler.HandleAsync,
            });
            _server.Start();
        }

        public async Task EndService()
        {
            if (_server is { } server)
            {
                _server = null;
                await server.DisposeAsync();
            }
        }

        public void Online(Guid? session = null, bool guest = true, StationLockMode mode = StationLockMode.Lock_on)
        {
            Agent.Connected();
            Agent.Configured(Config(guest, mode));
            Seat(session);
        }

        public void Seat(
            Guid? session, string name = "Juan", double usedSeconds = 5, bool staffLocked = false) =>
            Agent.SeatChanged(SeatData(session, name, usedSeconds, staffLocked));

        public void StaffMessage(string text) => Agent.CommandReceived(new HostCommandData
        {
            CommandId = Guid.NewGuid(),
            Command = HostCommandType.Message,
            Message = text,
            ExpiresInSeconds = 30,
        });

        public Task Poll() => Window.PollAsync(Token);

        public ValueTask DisposeAsync() => new(EndService());
    }

    private static HostConfigData Config(bool guest, StationLockMode mode) => new()
    {
        StationId = Guid.NewGuid(),
        StationNumber = 7,
        StationName = "PC 7",
        LockMode = mode,
        GuestSignInEnabled = guest,
        OfflineTimeoutSeconds = 180,
    };

    private static HostSeatStateData SeatData(
        Guid? session, string name = "Juan", double usedSeconds = 5, bool staffLocked = false)
    {
        // Deliberately far from this PC's clock: only server times may count.
        var start = new DateTimeOffset(2001, 3, 4, 5, 6, 7, TimeSpan.Zero);
        return new HostSeatStateData
        {
            ServerTime = start.AddSeconds(usedSeconds),
            Session = session is { } id
                ? new SeatSession
                {
                    SessionId = id,
                    CustomerKind = CustomerKind.Member,
                    DisplayName = name,
                    StartedAt = start,
                }
                : null,
            StaffLocked = staffLocked,
            Maintenance = false,
        };
    }

    private static void AssertNobody(ShellModel window)
    {
        Assert.Null(window.DisplayName);
        Assert.Null(window.TimeUsed);
        Assert.Null(window.Message);
        Assert.NotEqual(ShellScreen.Session, window.Screen);
    }

    // ---- Criterion 1: every monitor, on top, nothing of Windows changed ----

    [Fact]
    public void P2_19_the_cover_spans_all_monitors_and_keeps_the_form_on_the_primary_one()
    {
        var random = new Random(219);
        for (var i = 0; i < 500; i++)
        {
            var primary = new Size(random.Next(800, 3841), random.Next(600, 2161));
            var left = -random.Next(0, 4000);
            var top = -random.Next(0, 2500);
            var all = new Rect(
                left,
                top,
                -left + primary.Width + random.Next(0, 4000),
                -top + primary.Height + random.Next(0, 2500));

            var bounds = CoverBounds.For(all, primary);

            Assert.Equal(all, bounds.Window);
            Assert.Equal(primary, bounds.Content.Size);
            // In screen coordinates the form's corner is the primary monitor's corner.
            Assert.Equal(new Point(0, 0), new Point(bounds.Window.X + bounds.Content.X, bounds.Window.Y + bounds.Content.Y));
        }
    }

    [Fact]
    public void P2_19_the_cover_reads_the_size_of_all_monitors_and_is_applied_again_at_every_render()
    {
        var cover = File.ReadAllText(Path.Combine(UiFolder, "ScreenCover.cs"));
        foreach (var value in new[] { "VirtualScreenLeft", "VirtualScreenTop", "VirtualScreenWidth", "VirtualScreenHeight" })
        {
            Assert.Contains("SystemParameters." + value, cover, StringComparison.Ordinal);
        }
        Assert.Matches(@"Topmost\s*=\s*true", cover);

        var window = File.ReadAllText(Path.Combine(UiFolder, "MainWindow.xaml.cs"));
        Assert.Contains("_cover.Set(_model.Cover)", window, StringComparison.Ordinal);
    }

    [Fact]
    public void P2_19_no_keys_are_caught_and_no_shell_registry_or_policy_is_touched_by_the_window()
    {
        var forbidden = new Regex(
            @"DllImport|LibraryImport|Microsoft\.Win32|Registry|SetWindowsHook|RegisterHotKey|BlockInput|"
            + @"explorer\.exe|Winlogon|DisableTaskMgr|PreviewKey|KeyDown|KeyBinding|InputBindings|ProcessStartInfo|Process\.Start",
            RegexOptions.IgnoreCase);

        var found = UiSources("*.cs").Concat(UiSources("*.xaml"))
            .SelectMany(file => File.ReadLines(file).Where(line => !line.TrimStart().StartsWith("//", StringComparison.Ordinal) && forbidden.IsMatch(line))
                .Select(line => $"{Path.GetFileName(file)}: {line.Trim()}"));

        Assert.Empty(found);
    }

    // ---- Criterion 2: searching, and blocked or removed with the MAC address ----

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task P2_19_before_the_server_answers_the_PC_says_it_is_searching_and_the_image_default_locks(bool locked)
    {
        await using var pc = new Pc(lockByDefault: locked);

        await pc.Poll();

        Assert.Equal(ShellScreen.Searching, pc.Window.Screen);
        Assert.Equal(locked, pc.Window.Cover);
        Assert.False(pc.Window.ShowGuest);
        AssertNobody(pc.Window);
    }

    [Theory]
    [InlineData(DeviceRefusal.Blocked, RefusalReason.Blocked)]
    [InlineData(DeviceRefusal.Removed, RefusalReason.Removed)]
    [InlineData(DeviceRefusal.OtherBranch, RefusalReason.OtherBranch)]
    [InlineData(DeviceRefusal.ClientTooOld, RefusalReason.ClientTooOld)]
    public async Task P2_19_a_refused_PC_says_to_ask_staff_and_shows_its_MAC_address(
        DeviceRefusal refusal, RefusalReason shown)
    {
        await using var pc = new Pc();
        pc.Online(Guid.NewGuid());
        pc.Agent.NoteMacAddress(Mac);
        pc.Agent.Refused(refusal);

        await pc.Poll();

        Assert.Equal(ShellScreen.Refused, pc.Window.Screen);
        Assert.Equal(shown, pc.Window.Refusal);
        Assert.Equal(Mac, pc.Window.MacAddress);
        Assert.True(pc.Window.Cover);
        AssertNobody(pc.Window);
        foreach (var language in new[] { "en", "fil" })
        {
            var text = Strings.Resources.GetString("Refused" + shown, CultureInfo.GetCultureInfo(language))!;
            Assert.Matches("(?i)staff", text);
        }
    }

    // ---- Criterion 3: member sign-in, forced password change, guest, end session, staff message ----

    [Fact]
    public async Task P2_19_a_member_signs_in_and_is_shown_only_when_the_server_says_so()
    {
        await using var pc = new Pc();
        pc.Online();
        await pc.Poll();

        await pc.Window.SignInAsync("  juan ", FakePassword, Token);

        var (path, body) = Assert.Single(pc.Posts);
        Assert.Equal("client/login", path);
        var login = Assert.IsType<ClientLoginRequest>(body);
        Assert.Equal(("juan", FakePassword), (login.Username, login.Password));
        AssertNobody(pc.Window);

        pc.Seat(Guid.NewGuid());
        await pc.Poll();
        Assert.Equal(ShellScreen.Session, pc.Window.Screen);
        Assert.Equal("Juan", pc.Window.DisplayName);
        Assert.False(pc.Window.Cover);
    }

    [Fact]
    public async Task P2_19_a_temporary_password_is_replaced_through_the_change_password_route()
    {
        await using var pc = new Pc();
        pc.Online();
        pc.Server = path => path == "client/login" ? new ServerRefusedException(403, "password_change_required") : null;
        await pc.Poll();

        await pc.Window.SignInAsync("juan", FakePassword, Token);
        Assert.Equal(ShellScreen.NewPassword, pc.Window.Screen);
        AssertNobody(pc.Window);
        await pc.Window.ChangePasswordAsync(FakePassword, FakeNewPassword, FakeNewPassword, Token);

        var change = Assert.IsType<ClientChangePasswordRequest>(pc.Posts[^1].Body);
        Assert.Equal("client/change-password", pc.Posts[^1].Path);
        Assert.Equal(("juan", FakePassword, FakeNewPassword), (change.Username, change.CurrentPassword, change.NewPassword));

        pc.Seat(Guid.NewGuid());
        await pc.Poll();
        Assert.Equal(ShellScreen.Session, pc.Window.Screen);
    }

    [Fact]
    public async Task P2_19_the_guest_button_follows_the_setting_of_the_server()
    {
        await using var pc = new Pc();
        pc.Online(guest: false);
        await pc.Poll();
        Assert.False(pc.Window.ShowGuest);
        await pc.Window.GuestAsync(Token);
        Assert.Empty(pc.Posts);

        pc.Online(guest: true);
        await pc.Poll();
        Assert.True(pc.Window.ShowGuest);
        await pc.Window.GuestAsync(Token);
        Assert.Equal("client/guest", Assert.Single(pc.Posts).Path);
    }

    [Fact]
    public async Task P2_19_a_double_click_on_sign_in_or_guest_is_one_attempt()
    {
        await using var pc = new Pc();
        pc.Online();
        await pc.Poll();

        var first = pc.Window.GuestAsync(Token);
        var second = pc.Window.GuestAsync(Token);
        var third = pc.Window.SignInAsync("juan", FakePassword, Token);
        await Task.WhenAll(first, second, third);

        Assert.Single(pc.Posts);
    }

    [Fact]
    public async Task P2_19_ending_the_session_locks_at_once_without_the_server_and_is_reported_afterwards()
    {
        await using var pc = new Pc();
        var session = Guid.NewGuid();
        pc.Online(session);
        await pc.Poll();
        pc.Agent.Disconnected();
        await pc.Poll();
        Assert.True(pc.Window.ServerLost);

        await pc.Window.SignOutAsync(Token);

        AssertNobody(pc.Window);
        Assert.True(pc.Window.Cover);
        Assert.Null(pc.Window.Error);
        Assert.Empty(pc.Logouts);

        pc.Agent.Connected();
        // A message that was on its way must not give the session back.
        pc.Online(session);
        await pc.Agent.TickAsync(Token);
        await pc.Poll();

        var logout = Assert.Single(pc.Logouts);
        Assert.Equal(session, logout.SessionId);
        Assert.True(logout.SignedOutOffline);
        Assert.Equal(ShellScreen.SignIn, pc.Window.Screen);
        AssertNobody(pc.Window);
    }

    [Theory]
    [InlineData("Closing in ten minutes")]
    [InlineData("Line one\nLine two")]
    [InlineData("Sarado na po tayo sa ika-10")]
    public async Task P2_19_a_staff_message_is_shown_and_can_be_closed(string text)
    {
        await using var pc = new Pc();
        pc.Online(Guid.NewGuid());
        pc.StaffMessage(text);

        await pc.Poll();
        Assert.Equal(text, pc.Window.Message);

        pc.Window.DismissMessage();
        await pc.Poll();
        Assert.Null(pc.Window.Message);
    }

    // The contract (MessageText) allows 300 characters. An emoji is one character of those 300.
    [Fact]
    public async Task P2_19_a_staff_message_of_the_length_the_contract_allows_is_shown_whole()
    {
        var text = string.Concat(Enumerable.Repeat("\U0001F600", 300));
        await using var pc = new Pc();
        pc.Online(Guid.NewGuid());
        pc.StaffMessage(text);

        await pc.Poll();

        Assert.Equal(300, pc.Window.Message?.EnumerateRunes().Count());
    }

    [Fact]
    public void P2_19_a_long_staff_message_is_never_cut_in_the_middle_of_a_character()
    {
        var agent = new ClientAgent(
            new ClientStateMachine(true, new Clock()), (_, _) => Task.CompletedTask, NullLogger.Instance);
        agent.CommandReceived(new HostCommandData
        {
            CommandId = Guid.NewGuid(),
            Command = HostCommandType.Message,
            Message = "a" + string.Concat(Enumerable.Repeat("\U0001F600", 200)),
            ExpiresInSeconds = 30,
        });

        var shown = agent.View().Message!;

        Assert.False(char.IsHighSurrogate(shown[^1]), "The message ends in half a character.");
    }

    // ---- Criterion 4: name and time used from server times ----

    [Theory]
    [InlineData(0, "0:00:00")]
    [InlineData(59, "0:00:59")]
    [InlineData(3600, "1:00:00")]
    [InlineData(90061, "25:01:01")]
    [InlineData(-30, "0:00:00")]
    public async Task P2_19_the_time_used_is_counted_from_server_times_and_the_monotonic_timer(
        double usedAtServer, string shown)
    {
        await using var pc = new Pc();
        pc.Online();
        pc.Seat(Guid.NewGuid(), "Maria Ñ. Santos", usedAtServer);

        await pc.Poll();
        Assert.Equal("Maria Ñ. Santos", pc.Window.DisplayName);
        Assert.Equal(shown, pc.Window.TimeUsed);

        pc.Clock.Pass(61);
        pc.Agent.Contact();
        await pc.Poll();
        var seconds = (long)Math.Max(0, usedAtServer) + 61;
        Assert.Equal($"{seconds / 3600}:{seconds / 60 % 60:00}:{seconds % 60:00}", pc.Window.TimeUsed);
    }

    // ---- Criterion 5 (ADR 0024): a restart of the service ----

    // The real supervisor of the new service drops a stranger before reading anything from it.
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task P2_19_after_a_restart_of_the_service_a_window_left_open_shows_nothing_and_stays_covering(bool atConnection)
    {
        await using var pc = new Pc();
        pc.Online(Guid.NewGuid());
        pc.StaffMessage("Hello");
        await pc.Poll();
        Assert.Equal(ShellScreen.Session, pc.Window.Screen);

        await pc.EndService();
        pc.StartService(new CallerCheck(atConnection: atConnection, atRequest: !atConnection));
        pc.Online();

        // Being turned away proves nothing: the service ends this window, once its own one works.
        for (var second = 0; second < 300; second++)
        {
            await pc.Poll();
            AssertNobody(pc.Window);
            pc.Clock.Pass(1);
        }

        Assert.True(pc.Window.Cover, "The old window uncovered the screen.");
    }

    [Fact]
    public async Task P2_19_after_a_restart_of_the_service_the_user_has_to_sign_in_again()
    {
        await using var pc = new Pc();
        pc.Online(Guid.NewGuid());
        await pc.Poll();

        await pc.EndService();
        await pc.Poll();
        AssertNobody(pc.Window);
        pc.StartService();
        await pc.Poll();
        Assert.Equal(ShellScreen.Searching, pc.Window.Screen);
        AssertNobody(pc.Window);
        pc.Online();
        await pc.Poll();

        Assert.Equal(ShellScreen.SignIn, pc.Window.Screen);
        AssertNobody(pc.Window);
    }

    [Fact]
    public async Task P2_19_after_the_offline_timeout_the_window_shows_no_user()
    {
        await using var pc = new Pc();
        pc.Online(Guid.NewGuid());
        pc.StaffMessage("Hello");
        pc.Agent.Disconnected();
        pc.Clock.Pass(179);
        await pc.Poll();
        Assert.Equal(ShellScreen.Session, pc.Window.Screen);
        Assert.True(pc.Window.ServerLost);

        pc.Clock.Pass(1);
        await pc.Poll();

        Assert.Equal(ShellScreen.Searching, pc.Window.Screen);
        Assert.True(pc.Window.Cover);
        AssertNobody(pc.Window);
    }

    // ---- Criterion 6: no password is stored; all text in English and Filipino ----

    [Theory]
    [InlineData(null)]
    [InlineData("invalid_credentials")]
    [InlineData("password_change_required")]
    [InlineData("rate_limited")]
    public async Task P2_19_neither_the_window_nor_the_service_keeps_a_password(string? refusal)
    {
        await using var pc = new Pc();
        pc.Online();
        pc.Server = _ => refusal is null ? null : new ServerRefusedException(refusal == "rate_limited" ? 429 : 401, refusal);
        await pc.Poll();

        await pc.Window.SignInAsync("juan", FakePassword, Token);
        if (pc.Window.Screen == ShellScreen.NewPassword)
        {
            await pc.Window.ChangePasswordAsync(FakePassword, FakeNewPassword, FakeNewPassword, Token);
        }
        pc.Posts.Clear(); // The made-up server's own record.
        await pc.Poll();

        foreach (var holder in new object[] { pc.Window, pc.Handler, pc.Agent })
        {
            Assert.DoesNotContain(Strings_In(holder), text => text is FakePassword or FakeNewPassword);
        }
    }

    // Every string reachable through fields of this program's own types and their collections.
    private static List<string> Strings_In(object start)
    {
        var found = new List<string>();
        var seen = new HashSet<object>(ReferenceEqualityComparer.Instance);
        var queue = new Queue<object>([start]);
        while (queue.TryDequeue(out var item))
        {
            if (item is string text)
            {
                found.Add(text);
                continue;
            }
            if (!seen.Add(item))
            {
                continue;
            }
            if (item is IEnumerable items)
            {
                foreach (var entry in items)
                {
                    if (entry is not null)
                    {
                        queue.Enqueue(entry);
                    }
                }
            }
            if (item.GetType().Namespace?.StartsWith("Club", StringComparison.Ordinal) != true)
            {
                continue;
            }
            foreach (var field in item.GetType().GetFields(
                BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic))
            {
                if (field.GetValue(item) is { } value && value is not Delegate)
                {
                    queue.Enqueue(value);
                }
            }
        }
        return found;
    }

    [Fact]
    public void P2_19_the_window_program_writes_nothing_down()
    {
        var writes = new Regex(
            @"\bFile(Stream)?\.|new FileStream|StreamWriter|IsolatedStorage|Application\.Current\.Properties|"
            + @"Settings\.Default|Clipboard|Console\.Write|Trace\.|Debug\.Write|EventLog|ILogger");

        var found = UiSources("*.cs")
            .SelectMany(file => File.ReadLines(file).Where(line => writes.IsMatch(line))
                .Select(line => $"{Path.GetFileName(file)}: {line.Trim()}"));

        Assert.Empty(found);
    }

    [Fact]
    public void P2_19_passwords_are_typed_into_password_boxes_only()
    {
        XNamespace wpf = "http://schemas.microsoft.com/winfx/2006/xaml/presentation";
        XNamespace x = "http://schemas.microsoft.com/winfx/2006/xaml";
        var document = XDocument.Load(Path.Combine(UiFolder, "MainWindow.xaml"));

        Assert.Equal(["Username"], document.Descendants(wpf + "TextBox").Select(e => e.Attribute(x + "Name")?.Value));
        Assert.Equal(
            // "Code" is the staff or recovery code of P2-20.
            ["Password", "Current", "Next", "Again", "Code"],
            document.Descendants(wpf + "PasswordBox").Select(e => e.Attribute(x + "Name")?.Value));
    }

    [Fact]
    public void P2_19_no_text_is_written_into_the_window_outside_the_translations()
    {
        var markup = UiSources("*.xaml").SelectMany(file => XDocument.Load(file).Descendants())
            .SelectMany(element => element.Attributes()
                .Where(a => a.Name.LocalName is "Text" or "Content" or "Title" or "Header" or "ToolTip")
                .Select(a => $"{element.Name.LocalName}.{a.Name.LocalName}={a.Value}")
                .Concat(element.Nodes().OfType<XText>().Where(t => !string.IsNullOrWhiteSpace(t.Value)).Select(t => t.Value)));
        Assert.Empty(markup);

        var code = UiSources("*.cs")
            .SelectMany(file => File.ReadLines(file))
            .Where(line => Regex.IsMatch(line, @"(\.(Text|Content|Title|ToolTip)\s*=|MessageBox\.Show)[^;]*""[^""]*\p{L}[^""]*"""))
            .Where(line => !line.Contains("Strings.Get(", StringComparison.Ordinal));
        Assert.Empty(code);
    }

    [Fact]
    public void P2_19_every_text_key_the_window_names_exists_in_both_languages()
    {
        static List<string> Keys(string file) =>
            [.. XDocument.Load(Path.Combine(UiFolder, "Resources", file)).Root!.Elements("data")
                .Select(e => e.Attribute("name")!.Value)];

        var english = Keys("Strings.resx");
        var filipino = Keys("Strings.fil.resx");
        var named = UiSources("*.cs")
            .SelectMany(file => Regex.Matches(File.ReadAllText(file), @"(?:Strings\.Get|Fail)\(""(\w+)""\)"))
            .Select(match => match.Groups[1].Value)
            .Where(key => key is not ("State" or "Screen" or "Refused" or "Error"))
            .Concat(Enum.GetNames<ShellScreen>().Select(n => "Screen" + n))
            .Concat(Enum.GetNames<RefusalReason>().Select(n => "Refused" + n))
            .Concat(Enum.GetNames<ServiceLinkState>().Select(n => "State" + n))
            .Concat(Enum.GetNames<PipeOutcome>().Where(n => n != "Ok").Select(n => "Error" + n))
            .Distinct()
            .ToList();

        Assert.Empty(named.Except(english));
        Assert.Empty(named.Except(filipino));
        Assert.Equal(english.Order(StringComparer.Ordinal), filipino.Order(StringComparer.Ordinal));
    }

    [Fact]
    public void P2_19_a_Filipino_Windows_gets_the_Filipino_texts()
    {
        var english = Strings.Resources.GetString("SignIn", CultureInfo.InvariantCulture);

        var filipino = Strings.Resources.GetString("SignIn", CultureInfo.GetCultureInfo("fil-PH"));

        Assert.Equal("Mag-sign in", filipino);
        Assert.NotEqual(english, filipino);
    }

    // ---- Criterion 7: lock off means an ordinary window ----

    [Fact]
    public async Task P2_19_with_the_lock_off_no_screen_is_covered_whatever_happens()
    {
        await using var pc = new Pc(lockByDefault: true);
        pc.Online(mode: StationLockMode.Lock_off);
        async Task Check(ShellScreen screen)
        {
            await pc.Poll();
            Assert.Equal(screen, pc.Window.Screen);
            Assert.False(pc.Window.Cover);
        }

        await Check(ShellScreen.SignIn);
        pc.Seat(Guid.NewGuid(), staffLocked: true);
        await Check(ShellScreen.StaffLocked);
        pc.Agent.Refused(DeviceRefusal.Blocked);
        await Check(ShellScreen.Refused);
        await pc.EndService();
        for (var i = 0; i < 5; i++)
        {
            await Check(ShellScreen.NoService);
        }
    }

    // ---- Criterion 8: the pipe is lost ----

    [Fact]
    public async Task P2_19_ending_the_service_while_signed_in_drops_the_user_at_once_and_covers_again()
    {
        await using var pc = new Pc();
        pc.Online(Guid.NewGuid());
        pc.StaffMessage("Hello");
        await pc.Poll();

        await pc.EndService();
        await pc.Poll();
        AssertNobody(pc.Window);
        await pc.Poll();
        await pc.Poll();

        Assert.True(pc.Window.Cover);
        AssertNobody(pc.Window);
        Assert.DoesNotContain("Juan", Strings_In(pc.Window));
    }

    [Fact]
    public async Task P2_19_end_session_with_the_service_gone_is_not_shown_as_done()
    {
        await using var pc = new Pc();
        pc.Online(Guid.NewGuid());
        await pc.Poll();
        await pc.EndService();

        await pc.Window.SignOutAsync(Token);

        Assert.Equal("ErrorSignOut", pc.Window.Error);
        Assert.NotEqual(ShellScreen.SignIn, pc.Window.Screen);
        AssertNobody(pc.Window);
    }

    // ---- Rule 10 (ADR 0008): only the window the service started may act ----

    private sealed class Sessions : ISessionSystem
    {
        public string Nonce { get; private set; } = "";

        IReadOnlyList<GuestSession> ISessionSystem.Sessions() => [new GuestSession(1, Me, false)];

        public IWindowProcess Start(int sessionId, SecurityIdentifier account, LaunchSpec spec)
        {
            Nonce = spec.Variables[ChildEnvironment.NonceVariable];
            return new Window();
        }

        /// <summary>No program is started.</summary>
        private sealed class Window : IWindowProcess
        {
            public int Id => 4242;

            public bool HasExited => false;

            public void Kill()
            {
            }

            public void Dispose()
            {
            }
        }
    }

    [Theory]
    [InlineData(4242, true, true)]
    [InlineData(4242, false, false)]
    [InlineData(4243, true, false)]
    public async Task P2_19_rule_10_a_sign_in_is_taken_only_from_the_started_window_with_its_nonce(
        int callerProcess, bool rightNonce, bool taken)
    {
        await using var pc = new Pc();
        await pc.EndService();
        var sessions = new Sessions();
        var supervisor = new WindowSupervisor(
            sessions, Me, @"C:\club\ui.exe", _ => callerProcess, pc.Clock, NullLogger.Instance);
        supervisor.Tick();
        pc.StartService(supervisor);
        pc.Online();
        var client = new PipeClient(new PipeClientOptions
        {
            PipeName = pc.Name,
            ExpectedServiceAccount = Me,
            Nonce = rightNonce ? sessions.Nonce : new string('A', 64),
        });

        var (state, _) = await client.RequestAsync(
            new PipeRequest(PipeProtocol.Guest), TimeSpan.FromSeconds(10), Token);

        Assert.Equal(taken ? ServiceLinkState.Connected : ServiceLinkState.Rejected, state);
        Assert.Equal(taken ? 1 : 0, pc.Posts.Count);
    }
}
