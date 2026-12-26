using System.Text;
using System.Text.RegularExpressions;
using Xunit;

namespace Companion.Tests.Acceptance;

/// <summary>P1-31 limits: nothing installs, elevates, or changes the registry or Windows settings.</summary>
public class NoSystemChangesTests
{
    [Fact]
    public void The_source_has_nothing_that_installs_elevates_or_changes_windows()
    {
        var forbidden = new Regex(
            @"Microsoft\.Win32|\bRegistry(Key)?\b|requireAdministrator|highestAvailable|\brunas\b|\bnetsh\b|\bschtasks\b|\bsc\.exe\b|New-Service|ServiceInstaller|ServiceController|Process\.Start|ProcessStartInfo|DllImport|LibraryImport|EnvironmentVariableTarget\.(Machine|User)|SetAccessControl|INetFwPolicy|ListenAnyIP|IPAddress\.(IPv6)?Any\b|UseCors|AddCors",
            RegexOptions.IgnoreCase);
        var files = Directory.EnumerateFiles(Path.Combine(Support.CompanionFolder(), "src"), "*", SearchOption.AllDirectories)
            .Where(file => !Regex.IsMatch(file, @"[\\/](bin|obj)[\\/]"))
            // Lock files list package names (such as ServiceController), not code.
            .Where(file => Path.GetFileName(file) != "packages.lock.json")
            .ToList();

        Assert.NotEmpty(files);
        Assert.All(files, file => Assert.DoesNotMatch(forbidden, File.ReadAllText(file)));
        Assert.DoesNotContain(files, file => Regex.IsMatch(file, @"\.(ps1|bat|cmd|reg|wxs|msi|iss|nsi)$", RegexOptions.IgnoreCase));
    }

    [Fact]
    public void The_built_program_does_not_ask_for_elevation()
    {
        var program = Encoding.Latin1.GetString(File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "Companion.Service.exe")));

        Assert.DoesNotContain("requireAdministrator", program, StringComparison.Ordinal);
        Assert.DoesNotContain("highestAvailable", program, StringComparison.Ordinal);
    }
}
