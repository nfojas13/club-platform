using System.Net;
using System.Text.Json;
using Club.Contracts;

namespace Club.WindowsShared;

/// <summary>
/// The connection from a Windows app to the club server. It only reads the public status so far:
/// device pairing and authentication do not exist on the server yet.
/// </summary>
public sealed class ServerConnection : IDisposable
{
    public const int MaxResponseBytes = 4096;

    private static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(5);

    private readonly HttpClient _http;
    private readonly Uri _statusUrl;
    private readonly TimeSpan _timeout;

    /// <param name="serverUrl">The server's address, for example https://club.example. See <see cref="CheckServerUrl"/>.</param>
    public ServerConnection(Uri serverUrl)
        : this(serverUrl, CreateHandler(serverUrl), DefaultTimeout)
    {
    }

    internal ServerConnection(Uri serverUrl, HttpMessageHandler handler, TimeSpan timeout)
    {
        CheckServerUrl(serverUrl);
        var root = serverUrl.AbsoluteUri.EndsWith('/') ? serverUrl : new Uri(serverUrl.AbsoluteUri + "/");
        _statusUrl = new Uri(root, "api/v1/status");
        _timeout = timeout;
        // The limit is applied per call, so that it covers reading the body as well.
        _http = new HttpClient(handler) { Timeout = System.Threading.Timeout.InfiniteTimeSpan };
    }

    /// <summary>
    /// Requires https, except for this computer (loopback). The address may not carry a user name,
    /// password, query or fragment.
    /// </summary>
    /// <exception cref="ArgumentException">The address is not allowed. The message does not repeat it.</exception>
    public static void CheckServerUrl(Uri serverUrl)
    {
        ArgumentNullException.ThrowIfNull(serverUrl);
        var allowed = serverUrl.IsAbsoluteUri
            && (serverUrl.Scheme == Uri.UriSchemeHttps
                || (serverUrl.Scheme == Uri.UriSchemeHttp && serverUrl.IsLoopback))
            && serverUrl.UserInfo.Length == 0
            && serverUrl.Query.Length == 0
            && serverUrl.Fragment.Length == 0;
        if (!allowed)
        {
            throw new ArgumentException(
                "The server address must be https (http only for this computer), without user name, password, query or fragment.",
                nameof(serverUrl));
        }
    }

    public async Task<ServerStatusResult> GetStatusAsync(CancellationToken cancellationToken = default)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(_timeout);
        try
        {
            using var response = await _http
                .GetAsync(_statusUrl, HttpCompletionOption.ResponseHeadersRead, limit.Token)
                .ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.ServiceUnavailable)
            {
                return ServerStatusResult.NotReady;
            }
            if (response.StatusCode != HttpStatusCode.OK)
            {
                return ServerStatusResult.UnexpectedAnswer;
            }
            var body = await ReadCappedAsync(response.Content, limit.Token).ConfigureAwait(false);
            return body is not null && IsOk(body)
                ? ServerStatusResult.Ok
                : ServerStatusResult.UnexpectedAnswer;
        }
        catch (Exception error) when (error is HttpRequestException or IOException or OperationCanceledException)
        {
            cancellationToken.ThrowIfCancellationRequested();
            return ServerStatusResult.Unreachable;
        }
    }

    public void Dispose() => _http.Dispose();

    internal static SocketsHttpHandler CreateHandler(Uri serverUrl)
    {
        // Runs before the other constructor, so a bad address is refused here first.
        CheckServerUrl(serverUrl);
        return new()
        {
            // Plain http is only for this computer, so it must never be handed to a proxy.
            UseProxy = !(serverUrl.Scheme == Uri.UriSchemeHttp && serverUrl.IsLoopback),
            AllowAutoRedirect = false,
            UseCookies = false,
            // So that a change of the server's IP address is noticed by a long-running service.
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
        };
    }

    private static bool IsOk(byte[] body)
    {
        try
        {
            var status = JsonSerializer.Deserialize<PublicStatus>(body, ContractJson.Options);
            return status is { Status: PublicStatusStatus.Ok };
        }
        // The reader throws InvalidOperationException for text it cannot turn into a string.
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        {
            return false;
        }
    }

    /// <returns>The body, or null if it is longer than <see cref="MaxResponseBytes"/>.</returns>
    private static async Task<byte[]?> ReadCappedAsync(HttpContent content, CancellationToken cancellationToken)
    {
        await using var stream = await content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        var buffer = new byte[MaxResponseBytes + 1];
        var length = await stream
            .ReadAtLeastAsync(buffer, buffer.Length, throwOnEndOfStream: false, cancellationToken)
            .ConfigureAwait(false);
        return length > MaxResponseBytes ? null : buffer[..length];
    }
}
