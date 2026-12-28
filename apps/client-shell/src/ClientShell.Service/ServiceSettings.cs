using System.Security.Principal;
using ClientShell.Ipc;
using Club.WindowsShared;
using Microsoft.Extensions.Configuration;

namespace ClientShell.Service;

/// <summary>
/// The service's settings. Only the setup code is secret. An installed client keeps it in a settings
/// file that only SYSTEM and Administrators can read (P2-22), never in a machine environment variable
/// or on a command line, which other accounts can read. Whoever has the image or administrator rights
/// can still read it, so ADR 0023 gives the key no right beyond adding and posing as a PC.
/// </summary>
/// <param name="SetupCode">From the image. Holds a key, so it is never logged.</param>
/// <param name="FixedAddress">Where to try if the network and the name give nothing.</param>
/// <param name="LockByDefault">The image's lock default (ADR 0026).</param>
internal sealed record ServiceSettings(
    PipeServerOptions Pipe,
    Uri? ServerUrl,
    TimeSpan ServerCheckInterval,
    SetupCode? SetupCode = null,
    string? FixedAddress = null,
    bool LockByDefault = false)
{
    private const int DefaultCheckSeconds = 30;

    /// <param name="configuration">Where the settings are read from.</param>
    /// <param name="currentAccount">The account this process runs as: it owns the pipe and is the default UI account.</param>
    /// <exception cref="ArgumentException">A setting is not usable.</exception>
    public static ServiceSettings Read(IConfiguration configuration, SecurityIdentifier currentAccount)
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

        return new ServiceSettings(
            pipe, serverUrl, TimeSpan.FromSeconds(seconds), setupCode, fixedAddress, lockByDefault);
    }

    private static string? Value(IConfiguration configuration, string key) =>
        string.IsNullOrWhiteSpace(configuration[key]) ? null : configuration[key];

    private static SecurityIdentifier? Account(IConfiguration configuration, string key) =>
        Value(configuration, key) is { } sid ? new SecurityIdentifier(sid) : null;
}
