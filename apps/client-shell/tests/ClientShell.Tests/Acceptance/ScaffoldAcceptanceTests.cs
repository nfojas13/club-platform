// Acceptance tests for P1-30: what the solution holds, and that the client shell changes
// nothing in Windows (no registry, service installation, hooks, kiosk window, elevation or
// process policies). The source checks are meant to fail when lockdown work arrives, so that
// it arrives with a task and a security review of its own.
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using ClientShell.Core;
using Xunit;

namespace ClientShell.Tests.Acceptance;

public class ScaffoldAcceptanceTests
{
    private static readonly string Root = FindRoot();
    private static readonly string Shell = Path.Combine(Root, "apps", "client-shell");

    private static string FindRoot()
    {
        for (var folder = new DirectoryInfo(AppContext.BaseDirectory); folder is not null; folder = folder.Parent)
        {
            if (File.Exists(Path.Combine(folder.FullName, "global.json")))
            {
                return folder.FullName;
            }
        }
        throw new InvalidOperationException("The repository root was not found.");
    }

    private static IEnumerable<string> ProductFiles() =>
        new[] { Path.Combine(Shell, "src"), Path.Combine(Root, "packages", "windows-shared", "src") }
            .SelectMany(folder => Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories))
            .Where(file => !Path.GetRelativePath(Root, file).Split(Path.DirectorySeparatorChar).Any(part => part is "bin" or "obj"));

    [Theory]
    [InlineData("ClientShell.Service")]
    [InlineData("ClientShell.UI")]
    [InlineData("ClientShell.Ipc")]
    [InlineData("ClientShell.Core")]
    [InlineData("ClientShell.Tests")]
    public void P1_30_the_solution_has_the_project(string project)
    {
        var listed = XDocument.Load(Path.Combine(Shell, "ClientShell.slnx"))
            .Descendants("Project")
            .Select(element => element.Attribute("Path")!.Value)
            .Single(path => Path.GetFileNameWithoutExtension(path) == project);

        Assert.True(File.Exists(Path.Combine(Shell, listed)), listed);
    }

    [Fact]
    public void P1_30_no_project_switches_off_warnings_as_errors()
    {
        var files = ProductFiles().Where(f => f.EndsWith(".csproj", StringComparison.Ordinal))
            .Append(Path.Combine(Root, "Directory.Build.props"));

        Assert.All(files, file => Assert.DoesNotMatch(
            @"<(NoWarn|WarningsNotAsErrors)>|<TreatWarningsAsErrors>\s*false", File.ReadAllText(file)));
        Assert.Contains("<TreatWarningsAsErrors>true", File.ReadAllText(Path.Combine(Root, "Directory.Build.props")));
    }

    [Theory]
    [InlineData("registry", @"Microsoft\.Win32|\bRegistry(Key|Hive)?\b|\breg(\.exe)?\s+add\b")]
    [InlineData("service installation", @"ServiceInstaller|ServiceProcessInstaller|CreateService|\bsc(\.exe)?\s+create\b|New-Service|installutil")]
    [InlineData("hooks and native calls", @"SetWindowsHook|SetWinEventHook|RegisterHotKey|BlockInput|DllImport|LibraryImport|NativeLibrary")]
    [InlineData("kiosk window", @"Topmost|WindowStyle\s*=\s*""?(None|WindowStyle\.None)|WindowState\s*=\s*""?(Maximized|WindowState\.Maximized)|ResizeMode\s*=\s*""?NoResize|ShowInTaskbar")]
    [InlineData("elevation", @"requireAdministrator|highestAvailable|uiAccess|ApplicationManifest|""runas""|SeDebugPrivilege|AdjustTokenPrivileges")]
    [InlineData("process policy", @"SetProcessMitigationPolicy|JobObject|RtlSetProcessIsCritical|SetKernelObjectSecurity|ProcessCritical")]
    [InlineData("starting programs or autostart", @"Process\.Start|ProcessStartInfo|schtasks|TaskScheduler|SpecialFolder\.(Common)?Startup")]
    [InlineData("shell, firewall or group policy", @"Winlogon|DisableTaskMgr|netsh|gpedit|GroupPolicy|ManagementObject|System\.Management")]
    public void P1_30_nothing_in_the_client_changes_Windows(string what, string pattern)
    {
        var forbidden = new Regex(pattern, RegexOptions.CultureInvariant);

        var found = ProductFiles()
            .Where(file => Path.GetExtension(file) is ".cs" or ".xaml" or ".csproj" or ".json" or ".manifest" or ".ps1" or ".cmd" or ".bat")
            .Where(file => !file.EndsWith("packages.lock.json", StringComparison.Ordinal))
            .SelectMany(file => File.ReadLines(file).Select((line, number) => (file, line, number)))
            .Where(at => !at.line.TrimStart().StartsWith("//", StringComparison.Ordinal) && forbidden.IsMatch(at.line))
            .Select(at => $"{Path.GetRelativePath(Root, at.file)}:{at.number + 1}: {at.line.Trim()}")
            .ToList();

        Assert.True(found.Count == 0, $"{what}:\n{string.Join('\n', found)}");
    }

    [Theory]
    [InlineData("ClientShell.UI.exe")]
    [InlineData("ClientShell.Service.exe")]
    public void P1_30_the_built_program_does_not_ask_for_elevation(string program)
    {
        var text = Encoding.Latin1.GetString(File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, program)));

        Assert.DoesNotMatch("level=['\"](requireAdministrator|highestAvailable)", text);
        Assert.DoesNotMatch("uiAccess=['\"]true", text);
    }

    [Fact]
    public void P1_30_every_window_text_exists_in_English_and_Filipino()
    {
        static Dictionary<string, string> Texts(string file) => XDocument
            .Load(Path.Combine(Shell, "src", "ClientShell.UI", "Resources", file))
            .Root!.Elements("data")
            .ToDictionary(e => e.Attribute("name")!.Value, e => e.Element("value")!.Value);

        var english = Texts("Strings.resx");
        var filipino = Texts("Strings.fil.resx");

        Assert.Equal(english.Keys.Order(), filipino.Keys.Order());
        Assert.All(english.Values.Concat(filipino.Values), text => Assert.False(string.IsNullOrWhiteSpace(text)));
        Assert.All(Enum.GetNames<ServiceLinkState>(), state => Assert.Contains("State" + state, english.Keys));
    }
}
