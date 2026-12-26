using System.Collections.Concurrent;
using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using Companion.Drivers;
using Microsoft.Extensions.Logging;

namespace Companion.LocalUi;

/// <summary>Writes the status page. Every value goes in as encoded text, and the page has no script.</summary>
internal sealed partial class StatusPage(
    ServerStatusBoard server,
    IReceiptPrinter printer,
    ICashDrawer drawer,
    IBarcodeScanner scanner,
    IPaymentTerminal terminal,
    ILogger<StatusPage> logger)
{
    /// <summary>Devices whose last state check failed, so that only changes are logged.</summary>
    private readonly ConcurrentDictionary<string, bool> _failing = new(StringComparer.Ordinal);

    public const string Stylesheet =
        "body{font-family:sans-serif;margin:2rem;max-width:40rem}" +
        "table{border-collapse:collapse;width:100%}th,td{border:1px solid #888;padding:.4rem .6rem;text-align:left}";

    private static readonly TimeSpan DeviceTimeout = TimeSpan.FromSeconds(2);

    public async Task<string> RenderAsync(CultureInfo culture, CancellationToken cancellationToken)
    {
        string Text(string name) => HtmlEncoder.Default.Encode(Strings.Get(name, culture));

        var language = culture.TwoLetterISOLanguageName == "en" ? "en" : "fil";
        var html = new StringBuilder()
            .Append("<!DOCTYPE html><html lang=\"").Append(language).Append("\"><head><meta charset=\"utf-8\">")
            .Append("<meta http-equiv=\"refresh\" content=\"10\">")
            .Append("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">")
            .Append("<title>").Append(Text("Title")).Append("</title><link rel=\"stylesheet\" href=\"/style.css\"></head><body>")
            .Append("<p><a href=\"/?lang=en\">English</a> | <a href=\"/?lang=fil\">Filipino</a></p>")
            .Append("<h1>").Append(Text("Title")).Append("</h1><table>")
            .Append("<tr><th>").Append(Text("ServiceLabel")).Append("</th><td>").Append(Text("ServiceRunning")).Append("</td></tr>")
            .Append("<tr><th>").Append(Text("ServerLabel")).Append("</th><td>").Append(Text("Server" + server.State)).Append("</td></tr>")
            .Append("</table><h2>").Append(Text("DevicesLabel")).Append("</h2><table>");

        foreach (var (name, device) in new (string, IPosDevice)[]
        {
            ("DeviceReceiptPrinter", printer),
            ("DeviceCashDrawer", drawer),
            ("DeviceBarcodeScanner", scanner),
            ("DevicePaymentTerminal", terminal),
        })
        {
            html.Append("<tr><th>").Append(Text(name)).Append("</th><td>")
                .Append(Text("State" + await StateAsync(name, device, cancellationToken).ConfigureAwait(false)));
            if (device.IsSimulated)
            {
                html.Append(" (").Append(Text("Simulated")).Append(')');
            }
            html.Append("</td></tr>");
        }

        return html.Append("</table><p>").Append(Text("ReadOnly")).Append("</p></body></html>").ToString();
    }

    /// <returns>The state's name, or "Unknown" if the device does not answer in time or fails.</returns>
    private async Task<string> StateAsync(string name, IPosDevice device, CancellationToken cancellationToken)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(DeviceTimeout);
        try
        {
            var state = await device.GetStateAsync(limit.Token).WaitAsync(limit.Token).ConfigureAwait(false);
            if (_failing.TryRemove(name, out _))
            {
                LogAnswersAgain(logger, name);
            }
            return state.ToString();
        }
#pragma warning disable CA1031 // One broken device must not break the page.
        catch (Exception error) when (!cancellationToken.IsCancellationRequested)
        {
            if (_failing.TryAdd(name, true))
            {
                LogStateFailed(logger, name, error);
            }
            return "Unknown";
        }
#pragma warning restore CA1031
    }

    [LoggerMessage(Level = LogLevel.Warning, Message = "{Device} did not tell its state.")]
    private static partial void LogStateFailed(ILogger logger, string device, Exception error);

    [LoggerMessage(Level = LogLevel.Information, Message = "{Device} tells its state again.")]
    private static partial void LogAnswersAgain(ILogger logger, string device);
}
