using System.Security.Principal;
using ClientShell.Core;
using ClientShell.Ipc;
using Club.WindowsShared;
using Microsoft.Extensions.Configuration;

namespace ClientShell.Service;

/// <summary>The window the service starts and watches. It runs as the pipe's client account.</summary>
/// <param name="Program">Full path of the window program.</param>
/// <param name="Development">
/// Debug builds only: started in this process's own session and account, without LocalSystem.
/// </param>
internal sealed record WindowSettings(string Program, bool Development);

/// <summary>
/// The service's settings. Only the setup code is secret. An installed client keeps it in a settings
/// file that only SYSTEM and Administrators can read (P2-22), never in a machine environment variable
/// or on a command line, which other accounts can read. Whoever has the image or administrator rights
/// can still read it, so ADR 0023 gives the key no right beyond adding and posing as a PC.
/// </summary>
/// <param name="SetupCode">From the image. Holds a key, so it is never logged.</param>
/// <param name="FixedAddress">Where to try if the network and the name give nothing.</param>
/// <param name="LockByDefault">The image's lock default (ADR 0026).</param>
/// <param name="Window">Null when no window is started: it is run by hand and only pings.</param>
/// <param name="RecoveryHash">From the image: the salted slow hash of the recovery code (ADR 0026).</param>
internal sealed record ServiceSettings(
    PipeServerOptions Pipe,
    Uri? ServerUrl,
    TimeSpan ServerCheckInterval,
    SetupCode? SetupCode = null,
    string? FixedAddress = null,
    bool LockByDefault = false,
    WindowSettings? Window = null,
    RecoveryCodeHash? RecoveryHash = null)
{
    public const string WindowProgram = "ClientShell.UI.exe";

    private const int DefaultCheckSeconds = 30;

    /// <param name="configuration">Where the settings are read from.</param>
    /// <param name="currentAccount">The account this process runs as: it owns the pipe and is the default UI account.</param>
    /// <param name="allowDevelopment">Whether this is a Debug build, where <c>Window:Program</c> may be set.</param>
    /// <exception cref="ArgumentException">A setting is not usable.</exception>
    public static ServiceSettings Read(
        IConfiguration configuration,
        SecurityIdentifier currentAccount,
        bool allowDevelopment = false)
    {
        // The pipe is owned by the account of the process. The setting only states which one that is meant to be.
        if (Account(configuration, "Pipe:ServiceSid") is { } expected && !expected.Equals(currentAccount))
        {
            throw new ArgumentException("Pipe:ServiceSid is not the account this service runs as.");
        }

        var pipe = new PipeServerOptions
        {
            PipeName = Value(configuration, "Pipe:Name") ?? PipeProtocol.DefaultPipeName,
            ServiceAccount = currentAccount,
            ClientAccount = Account(configuration, "Pipe:ClientSid") ?? currentAccount,
        };

        Uri? serverUrl = null;
        if (Value(configuration, "Server:Url") is { } url)
        {
            if (!Uri.TryCreate(url, UriKind.Absolute, out serverUrl))
            {
                throw new ArgumentException("Server:Url is not an address.");
            }
            ServerConnection.CheckServerUrl(serverUrl);
        }

        var seconds = DefaultCheckSeconds;
        if (Value(configuration, "Server:CheckSeconds") is { } text
            && (!int.TryParse(text, out seconds) || seconds is < 5 or > 3600))
        {
            throw new ArgumentException("Server:CheckSeconds must be a number from 5 to 3600.");
        }

        var setupCode = Value(configuration, "Server:SetupCode") is { } code ? SetupCode.Parse(code) : null;
        var fixedAddress = Value(configuration, "Server:FixedAddress");
        if (fixedAddress is not null)
        {
            ServerFinder.ParseAddress(fixedAddress, SetupCode.DefaultPort);
        }

        var lockByDefault = Value(configuration, "Lock:Default") switch
        {
            null or "off" => false,
            "on" => true,
            _ => throw new ArgumentException("Lock:Default must be on or off."),
        };

        // The window's program is never a setting of an installed client: the service would start
        // whatever it names.
        WindowSettings? window = null;
        if (Value(configuration, "Window:Program") is { } program)
        {
            if (!allowDevelopment || !pipe.ClientAccount.Equals(currentAccount) || !Path.IsPathFullyQualified(program))
            {
                throw new ArgumentException(
                    "Window:Program is a full path, only for Debug builds and only for this account.");
            }
            window = new WindowSettings(program, Development: true);
        }
        else if (!pipe.ClientAccount.Equals(currentAccount))
        {
            window = new WindowSettings(Path.Combine(AppContext.BaseDirectory, WindowProgram), Development: false);
        }

        var recovery = Value(configuration, "Recovery:CodeHash") is { } hash ? RecoveryCodeHash.Parse(hash) : null;

        return new ServiceSettings(
            pipe, serverUrl, TimeSpan.FromSeconds(seconds), setupCode, fixedAddress, lockByDefault, window, recovery);
    }

    private static string? Value(IConfiguration configuration, string key) =>
        string.IsNullOrWhiteSpace(configuration[key]) ? null : configuration[key];

    private static SecurityIdentifier? Account(IConfiguration configuration, string key) =>
        Value(configuration, key) is { } sid ? new SecurityIdentifier(sid) : null;
}
