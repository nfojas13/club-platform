using System.Security.Principal;
using ClientShell.Ipc;
using Club.WindowsShared;
using Microsoft.Extensions.Configuration;

namespace ClientShell.Service;

/// <summary>The service's settings. None of them is a secret.</summary>
internal sealed record ServiceSettings(PipeServerOptions Pipe, Uri? ServerUrl, TimeSpan ServerCheckInterval)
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

        return new ServiceSettings(pipe, serverUrl, TimeSpan.FromSeconds(seconds));
    }

    private static string? Value(IConfiguration configuration, string key) =>
        string.IsNullOrWhiteSpace(configuration[key]) ? null : configuration[key];

    private static SecurityIdentifier? Account(IConfiguration configuration, string key) =>
        Value(configuration, key) is { } sid ? new SecurityIdentifier(sid) : null;
}
