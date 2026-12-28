using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;

namespace Club.WindowsShared;

/// <summary>A search: the checked connection, or why each address tried was not accepted.</summary>
public sealed record ServerSearch(VerifiedConnection? Connection, IReadOnlyList<ServerRejection> Rejections);

/// <summary>
/// Finds the server with nothing typed on the PC: asks the network, then tries the name in the setup
/// code, then the fixed address of the image (ADR 0023). Nothing is remembered between searches.
/// </summary>
public sealed class ServerFinder
{
    private const int AtOnce = 8;

    private readonly SetupCode _code;
    private readonly (string Host, int Port)? _fixed;
    private readonly IDiscovery _discovery;
    private readonly Func<string, CancellationToken, Task<IPAddress[]>> _resolve;
    private readonly X509ChainPolicy? _trust;

    /// <param name="code">The setup code of the image.</param>
    /// <param name="fixedAddress">host or host:port, or null. See <see cref="ParseAddress"/>.</param>
    public ServerFinder(SetupCode code, string? fixedAddress)
        : this(code, fixedAddress, new UdpDiscovery(), Dns.GetHostAddressesAsync, trust: null)
    {
    }

    internal ServerFinder(
        SetupCode code,
        string? fixedAddress,
        IDiscovery discovery,
        Func<string, CancellationToken, Task<IPAddress[]>> resolve,
        X509ChainPolicy? trust)
    {
        ArgumentNullException.ThrowIfNull(code);
        _code = code;
        _fixed = fixedAddress is null ? null : ParseAddress(fixedAddress, code.Port);
        _discovery = discovery;
        _resolve = resolve;
        _trust = trust;
    }

    public SetupCode Code => _code;

    /// <exception cref="ArgumentException">Not a host name or IP address with an optional port.</exception>
    public static (string Host, int Port) ParseAddress(string address, int defaultPort)
    {
        ArgumentNullException.ThrowIfNull(address);
        if (Uri.TryCreate("tcp://" + address, UriKind.Absolute, out var uri)
            && uri.Host.Length > 0
            && uri.UserInfo.Length == 0
            && uri.AbsolutePath is "" or "/"
            && uri.Query.Length == 0
            && uri.Fragment.Length == 0
            && uri.Port != 0)
        {
            return (uri.DnsSafeHost, uri.Port < 0 ? defaultPort : uri.Port);
        }
        throw new ArgumentException("The fixed server address is not a host with an optional port.", nameof(address));
    }

    public async Task<ServerSearch> FindAsync(CancellationToken cancellationToken)
    {
        var rejections = new List<ServerRejection>();
        IReadOnlyList<IPEndPoint> answers;
        try
        {
            answers = await _discovery.AskAsync(cancellationToken).ConfigureAwait(false);
        }
#pragma warning disable CA1031 // The name and the fixed address must still be tried.
        catch (Exception) when (!cancellationToken.IsCancellationRequested)
        {
            answers = [];
        }
#pragma warning restore CA1031
        var connection = await TryAsync(answers, rejections, cancellationToken).ConfigureAwait(false)
            ?? await TryNameAsync(_code.ServerName, _code.Port, rejections, cancellationToken).ConfigureAwait(false);
        if (connection is null && _fixed is { } address)
        {
            connection = await TryNameAsync(address.Host, address.Port, rejections, cancellationToken).ConfigureAwait(false);
        }
        return new ServerSearch(connection, rejections);
    }

    /// <summary>A new connection to an address found before, checked again from the start.</summary>
    internal Task<VerifiedConnection> OpenAsync(IPEndPoint server, CancellationToken cancellationToken) =>
        VerifiedConnection.OpenAsync(_code, server, _trust, cancellationToken);

    private async Task<VerifiedConnection?> TryNameAsync(
        string host, int port, List<ServerRejection> rejections, CancellationToken cancellationToken)
    {
        IPAddress[] addresses;
        try
        {
            addresses = IPAddress.TryParse(host, out var literal)
                ? [literal]
                : await _resolve(host, cancellationToken).WaitAsync(TimeSpan.FromSeconds(5), cancellationToken)
                    .ConfigureAwait(false);
        }
        catch (Exception error) when (error is SocketException or ArgumentException or TimeoutException)
        {
            rejections.Add(ServerRejection.Unreachable);
            return null;
        }
        return await TryAsync(
                [.. addresses.Take(AtOnce).Select(address => new IPEndPoint(address, port))], rejections, cancellationToken)
            .ConfigureAwait(false);
    }

    /// <summary>Every address is tried; the first that passes both checks is used.</summary>
    private async Task<VerifiedConnection?> TryAsync(
        IReadOnlyList<IPEndPoint> servers, List<ServerRejection> rejections, CancellationToken cancellationToken)
    {
        foreach (var batch in servers.Chunk(AtOnce))
        {
            using var rest = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            var open = batch.Select(server => OpenAsync(server, rest.Token)).ToList();
            VerifiedConnection? found = null;
            while (open.Count > 0)
            {
                var done = await Task.WhenAny(open).ConfigureAwait(false);
                open.Remove(done);
                try
                {
                    var connection = await done.ConfigureAwait(false);
                    if (found is null)
                    {
                        found = connection;
                        await rest.CancelAsync().ConfigureAwait(false);
                    }
                    else
                    {
                        connection.Dispose();
                    }
                }
                catch (ServerRejectedException error)
                {
                    rejections.Add(error.Reason);
                }
                catch (OperationCanceledException)
                {
                    // Another address won, or the caller gave up (thrown below).
                }
            }
            if (cancellationToken.IsCancellationRequested)
            {
                found?.Dispose();
                cancellationToken.ThrowIfCancellationRequested();
            }
            if (found is not null)
            {
                return found;
            }
        }
        return null;
    }
}
