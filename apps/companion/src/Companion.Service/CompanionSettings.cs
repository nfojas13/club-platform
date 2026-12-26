using System.Globalization;
using Club.WindowsShared;
using Microsoft.Extensions.Configuration;

namespace Companion.Service;

/// <summary>The Companion's settings. None of them is a secret.</summary>
internal sealed record CompanionSettings(int Port, CultureInfo Culture, Uri? ServerUrl, TimeSpan ServerCheckInterval)
{
    public const int DefaultPort = 5717;

    private const int DefaultCheckSeconds = 30;

    /// <exception cref="ArgumentException">A setting is not usable.</exception>
    public static CompanionSettings Read(IConfiguration configuration)
    {
        var port = Number(configuration, "LocalUi:Port", DefaultPort, 0, 65535);

        var language = Value(configuration, "LocalUi:Language") ?? "en";
        if (language is not ("en" or "fil"))
        {
            throw new ArgumentException("LocalUi:Language must be en or fil.");
        }

        Uri? serverUrl = null;
        if (Value(configuration, "Server:Url") is { } url)
        {
            if (!Uri.TryCreate(url, UriKind.Absolute, out serverUrl))
            {
                throw new ArgumentException("Server:Url is not an address.");
            }
            ServerConnection.CheckServerUrl(serverUrl);
        }

        var seconds = Number(configuration, "Server:CheckSeconds", DefaultCheckSeconds, 5, 3600);

        return new CompanionSettings(port, CultureInfo.GetCultureInfo(language), serverUrl, TimeSpan.FromSeconds(seconds));
    }

    private static string? Value(IConfiguration configuration, string key) =>
        string.IsNullOrWhiteSpace(configuration[key]) ? null : configuration[key];

    private static int Number(IConfiguration configuration, string key, int fallback, int min, int max)
    {
        if (Value(configuration, key) is not { } text)
        {
            return fallback;
        }
        return int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var number) && number >= min && number <= max
            ? number
            : throw new ArgumentException($"{key} must be a number from {min} to {max}.");
    }
}
