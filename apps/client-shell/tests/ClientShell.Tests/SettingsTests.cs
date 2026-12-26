using System.Collections;
using System.Globalization;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using ClientShell.Core;
using ClientShell.Ipc;
using ClientShell.Service;
using ClientShell.UI;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace ClientShell.Tests;

public class SettingsTests
{
    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;

    private static IConfiguration Config(params (string Key, string Value)[] values) =>
        new ConfigurationBuilder()
            .AddInMemoryCollection(values.ToDictionary(v => v.Key, v => (string?)v.Value))
            .Build();

    [Fact]
    public void Service_defaults_to_the_current_user_and_no_server()
    {
        var settings = ServiceSettings.Read(Config(), Me);

        Assert.Equal(Me, settings.Pipe.ServiceAccount);
        Assert.Equal(Me, settings.Pipe.ClientAccount);
        Assert.Null(settings.ServerUrl);
    }

    [Fact]
    public void Service_and_ui_accounts_are_separate_settings()
    {
        var settings = ServiceSettings.Read(Config(("Pipe:ClientSid", "S-1-5-21-1-2-3-1001")), Me);

        Assert.Equal(Me, settings.Pipe.ServiceAccount);
        Assert.Equal("S-1-5-21-1-2-3-1001", settings.Pipe.ClientAccount.Value);
    }

    [Theory]
    [InlineData("Server:Url", "http://club.example")]
    [InlineData("Server:Url", "not an address")]
    [InlineData("Server:CheckSeconds", "0")]
    [InlineData("Pipe:ClientSid", "guest")]
    public void Service_refuses_bad_settings(string key, string value) =>
        Assert.ThrowsAny<ArgumentException>(() => ServiceSettings.Read(Config((key, value)), Me));

    private static readonly SecurityIdentifier LocalSystem = new("S-1-5-18");

    private static string? Overrides(string name) => name switch
    {
        "CLUBSHELL_PIPE_NAME" => "other-pipe",
        "CLUBSHELL_SERVICE_SID" => "current",
        "CLUBSHELL_UI_CULTURE" => "fil",
        _ => null,
    };

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void Ui_expects_local_system_on_the_default_pipe(bool allowOverrides)
    {
        var settings = UiSettings.Read(_ => null, Me, allowOverrides);

        Assert.Equal(LocalSystem, settings.Pipe.ExpectedServiceAccount);
        Assert.Equal(PipeProtocol.DefaultPipeName, settings.Pipe.PipeName);
    }

    [Fact]
    public void Ui_ignores_pipe_overrides_unless_they_are_allowed()
    {
        var settings = UiSettings.Read(Overrides, Me, allowDevelopmentOverrides: false);

        Assert.Equal(LocalSystem, settings.Pipe.ExpectedServiceAccount);
        Assert.Equal(PipeProtocol.DefaultPipeName, settings.Pipe.PipeName);
        Assert.Equal("fil", settings.Culture?.Name);
    }

    [Fact]
    public void Ui_applies_allowed_overrides()
    {
        var settings = UiSettings.Read(Overrides, Me, allowDevelopmentOverrides: true);

        Assert.Equal(Me, settings.Pipe.ExpectedServiceAccount);
        Assert.Equal("other-pipe", settings.Pipe.PipeName);

        var bySid = UiSettings.Read(
            name => name == "CLUBSHELL_SERVICE_SID" ? "S-1-5-21-1-2-3-1001" : null, Me, true);
        Assert.Equal("S-1-5-21-1-2-3-1001", bySid.Pipe.ExpectedServiceAccount.Value);
    }

    [Fact]
    public async Task Ui_by_default_sends_nothing_to_a_pipe_of_the_current_user()
    {
        var token = TestContext.Current.CancellationToken;
        var name = "club-test-" + Guid.NewGuid().ToString("N");
        var security = new PipeSecurity();
        security.AddAccessRule(new PipeAccessRule(Me, PipeAccessRights.FullControl, AccessControlType.Allow));
        security.SetOwner(Me);
        await using var fake = NamedPipeServerStreamAcl.Create(
            name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 0, 0, security);
        // Listen before the client connects: it leaves at once, which fails a wait that starts later.
        var connected = fake.WaitForConnectionAsync(token);
        var received = Task.Run(
            async () =>
            {
                await connected;
                using var bytes = new MemoryStream();
                await fake.CopyToAsync(bytes, token);
                return bytes.Length;
            },
            token);

        var settings = UiSettings.Read(_ => null, Me, allowDevelopmentOverrides: false);
        var state = await new PipeClient(settings.Pipe with { PipeName = name }).PingAsync(token);

        Assert.Equal(ServiceLinkState.Untrusted, state);
        Assert.Equal(0, await received.WaitAsync(TimeSpan.FromSeconds(10), token));
    }

    [Theory]
    [InlineData("S-1-5-32-544")] // Administrators
    [InlineData("S-1-5-32-545")] // Users
    [InlineData("S-1-2-0")] // LOCAL
    [InlineData("S-1-5-113")] // Local account
    [InlineData("S-1-5-114")]
    [InlineData("S-1-1-0")] // Everyone
    [InlineData("S-1-5-18")] // LocalSystem, when the service is not
    [InlineData("S-1-5-21-1-2-3-513")] // Domain Users
    [InlineData("S-1-5-21-1-2-3")] // A machine, not an account
    public void Only_a_user_account_can_be_the_ui_account(string sid) =>
        Assert.Throws<ArgumentException>(() => new PipeServer(new PipeServerOptions
        {
            ServiceAccount = Me,
            ClientAccount = new SecurityIdentifier(sid),
        }));

    [Theory]
    [InlineData("S-1-5-21-1-2-3-1001")]
    [InlineData("S-1-5-21-1-2-3-501")] // Guest
    public async Task A_user_account_can_be_the_ui_account(string sid)
    {
        await using var server = new PipeServer(new PipeServerOptions
        {
            ServiceAccount = Me,
            ClientAccount = new SecurityIdentifier(sid),
        });
    }

    [Fact]
    public void A_service_account_setting_that_is_not_the_process_account_stops_the_start()
    {
        Assert.Throws<ArgumentException>(
            () => ServiceSettings.Read(Config(("Pipe:ServiceSid", "S-1-5-21-1-2-3-1001")), Me));
        Assert.Equal(Me, ServiceSettings.Read(Config(("Pipe:ServiceSid", Me.Value)), Me).Pipe.ServiceAccount);
    }

    [Fact]
    public void English_and_filipino_have_every_text()
    {
        static SortedSet<string> Keys(CultureInfo culture) => new(
            Strings.Resources.GetResourceSet(culture, createIfNotExists: true, tryParents: false)!
                .Cast<DictionaryEntry>()
                .Select(entry => (string)entry.Key),
            StringComparer.Ordinal);

        var english = Keys(CultureInfo.InvariantCulture);

        Assert.Equal(english, Keys(CultureInfo.GetCultureInfo("fil")));
        Assert.All(Enum.GetNames<ServiceLinkState>(), state => Assert.Contains("State" + state, english));
    }
}
