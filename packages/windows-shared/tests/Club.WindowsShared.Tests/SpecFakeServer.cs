using System.Collections.Concurrent;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;

namespace Club.WindowsShared.Tests;

/// <summary>A test authority and the server certificates it signs. Nothing is added to Windows.</summary>
internal sealed class SpecAuthority : IDisposable
{
    public const string Name = "club.spec.test";

    private readonly RSA _key = RSA.Create(2048);
    private readonly X509Certificate2 _root;

    public SpecAuthority()
    {
        var request = new CertificateRequest("CN=Spec authority", _key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, true));
        request.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign, true));
        _root = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-30), DateTimeOffset.UtcNow.AddDays(30));
    }

    public X509ChainPolicy Trust()
    {
        var policy = new X509ChainPolicy
        {
            TrustMode = X509ChainTrustMode.CustomRootTrust,
            RevocationMode = X509RevocationMode.NoCheck,
        };
        policy.CustomTrustStore.Add(_root);
        return policy;
    }

    public X509Certificate2 Issue(string name = Name, bool expired = false)
    {
        using var key = RSA.Create(2048);
        var request = new CertificateRequest($"CN={name}", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var names = new SubjectAlternativeNameBuilder();
        names.AddDnsName(name);
        request.CertificateExtensions.Add(names.Build());
        request.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension([new Oid("1.3.6.1.5.5.7.3.1")], false));
        using var signed = request.Create(
            _root,
            DateTimeOffset.UtcNow.AddDays(-10),
            expired ? DateTimeOffset.UtcNow.AddDays(-1) : DateTimeOffset.UtcNow.AddDays(10),
            RandomNumberGenerator.GetBytes(12));
        using var withKey = signed.CopyWithPrivateKey(key);
        return X509CertificateLoader.LoadPkcs12(withKey.Export(X509ContentType.Pkcs12), null);
    }

    public void Dispose()
    {
        _root.Dispose();
        _key.Dispose();
    }
}

internal sealed record SpecRequest(int Connection, string Method, string Target, string Headers, string Body)
{
    public string Path => Target.Split('?')[0];

    public string Everything => $"{Method} {Target}\n{Headers}\n{Body}";
}

internal sealed record SpecMessage(int Connection, JsonElement Json)
{
    public string Type => Json.GetProperty("type").GetString()!;
}

internal sealed record SpecReply(int Status, string Body, string? Location = null)
{
    public static SpecReply Problem(int status, string code, string detail = "no") => new(
        status,
        JsonSerializer.Serialize(new { title = "Refused", status, code, detail }));
}

/// <summary>A club server written from the contract: HTTPS on loopback, the device routes and the host socket.</summary>
internal sealed class SpecServer : IAsyncDisposable
{
    public const string Key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    public const string OtherKey = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA";

    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly X509Certificate2 _certificate;
    private readonly CancellationTokenSource _stop = new();
    private readonly ConcurrentBag<TcpClient> _clients = [];
    private int _connections;
    private int _tokens;
    private volatile Socket? _live;

    public SpecServer(X509Certificate2 certificate)
    {
        _certificate = certificate;
        _listener.Start();
        _ = AcceptAsync();
    }

    public IPEndPoint EndPoint => (IPEndPoint)_listener.LocalEndpoint;

    public ConcurrentQueue<SpecRequest> Requests { get; } = new();

    public ConcurrentQueue<SpecMessage> Messages { get; } = new();

    /// <summary>The key this server knows.</summary>
    public string KnownKey { get; set; } = Key;

    /// <summary>Replaces the answer of a route. Null keeps the normal one. Read at every request.</summary>
    public Func<SpecRequest, SpecReply?> Override { get; set; } = _ => null;

    public int TokenLifetimeSeconds { get; set; } = 600;

    public WebSocket? Live => _live?.Value;

    public static string CodeText(int port, string key = Key) => $"CLUB1:{SpecAuthority.Name}:{port}:{key}";

    /// <summary>ADR 0027: HMAC-SHA-256 keyed with SHA-256(key) over the context, the nonce and the key id.</summary>
    public static string Proof(string key, string nonce)
    {
        var hash = SHA256.HashData(System.Buffers.Text.Base64Url.DecodeFromChars(key));
        return Base64(HMACSHA256.HashData(
            hash, Encoding.UTF8.GetBytes($"club-server-proof-v1\n{nonce}\n{KeyId(key)}")));
    }

    public static string KeyId(string key) => Convert.ToHexStringLower(
        SHA256.HashData(SHA256.HashData(System.Buffers.Text.Base64Url.DecodeFromChars(key))))[..16];

    public async Task SendAsync(string type, object data)
    {
        var text = JsonSerializer.Serialize(new
        {
            id = Guid.NewGuid(),
            type,
            v = 1,
            branchId = Guid.NewGuid(),
            occurredAt = "2026-12-28T06:00:00Z",
            data,
        });
        await Live!.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, true, _stop.Token);
    }

    public Task CloseSocketAsync(int code) =>
        Live!.CloseOutputAsync((WebSocketCloseStatus)code, "spec", _stop.Token);

    private static string Base64(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private async Task AcceptAsync()
    {
        try
        {
            while (!_stop.IsCancellationRequested)
            {
                var client = await _listener.AcceptTcpClientAsync(_stop.Token);
                _clients.Add(client);
                _ = ServeAsync(client, Interlocked.Increment(ref _connections));
            }
        }
        catch (Exception) when (_stop.IsCancellationRequested)
        {
        }
    }

    private async Task ServeAsync(TcpClient client, int connection)
    {
        try
        {
            await using var tls = new SslStream(client.GetStream());
            await tls.AuthenticateAsServerAsync(
                new SslServerAuthenticationOptions { ServerCertificate = _certificate }, _stop.Token);
            while (true)
            {
                var request = await ReadAsync(tls, connection);
                if (request is null)
                {
                    return;
                }
                Requests.Enqueue(request);
                var reply = Override(request);
                if (reply is null && request.Path == "/ws/v1/host")
                {
                    await SocketAsync(tls, request);
                    return;
                }
                await WriteAsync(tls, reply ?? Answer(request));
            }
        }
        catch (Exception error) when (error is IOException or OperationCanceledException or WebSocketException
            or ObjectDisposedException or System.Security.Authentication.AuthenticationException or SocketException)
        {
        }
        finally
        {
            client.Dispose();
        }
    }

    private SpecReply Answer(SpecRequest request)
    {
        var identity = new
        {
            deviceId = Guid.Parse("0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4b02"),
            branchId = Guid.Parse("0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4b03"),
            stationId = Guid.Parse("0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4b04"),
            stationNumber = 7,
            stationName = "PC-07",
        };
        switch (request.Path)
        {
            case "/api/v1/devices/proof":
                var query = request.Target.Split('?')[1].Split('&').Select(part => part.Split('='))
                    .ToDictionary(part => part[0], part => Uri.UnescapeDataString(part[1]));
                return query["keyId"] == KeyId(KnownKey)
                    ? new SpecReply(200, JsonSerializer.Serialize(new { proof = Proof(KnownKey, query["nonce"]) }))
                    : SpecReply.Problem(401, "setup_key_invalid");
            case "/api/v1/devices/hello":
                return new SpecReply(200, JsonSerializer.Serialize(identity));
            case "/api/v1/devices/token":
                return new SpecReply(200, JsonSerializer.Serialize(new
                {
                    accessToken = $"spec-device-token-{Interlocked.Increment(ref _tokens)}",
                    accessTokenExpiresAt = "2026-12-28T06:10:00Z",
                    expiresInSeconds = TokenLifetimeSeconds,
                    device = identity,
                }));
            case "/api/v1/client/logout":
                return new SpecReply(204, "");
            default:
                return SpecReply.Problem(404, "not_found");
        }
    }

    private async Task SocketAsync(SslStream tls, SpecRequest request)
    {
        var key = request.Headers.Split('\n')
            .First(line => line.StartsWith("Sec-WebSocket-Key:", StringComparison.OrdinalIgnoreCase))
            .Split(':', 2)[1].Trim();
#pragma warning disable CA5350 // The WebSocket handshake is defined with SHA-1.
        var accept = Convert.ToBase64String(
            SHA1.HashData(Encoding.ASCII.GetBytes(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
#pragma warning restore CA5350
        await tls.WriteAsync(
            Encoding.ASCII.GetBytes(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                + $"Sec-WebSocket-Accept: {accept}\r\n\r\n"),
            _stop.Token);
        using var socket = WebSocket.CreateFromStream(tls, true, null, TimeSpan.Zero);
        var buffer = new byte[65536];
        var length = 0;
        while (true)
        {
            var read = await socket.ReceiveAsync(buffer.AsMemory(length), _stop.Token);
            if (read.MessageType == WebSocketMessageType.Close)
            {
                return;
            }
            length += read.Count;
            if (!read.EndOfMessage)
            {
                continue;
            }
            using var document = JsonDocument.Parse(buffer.AsMemory(0, length));
            length = 0;
            var message = new SpecMessage(request.Connection, document.RootElement.Clone());
            Messages.Enqueue(message);
            if (message.Type == "authenticate")
            {
                _live = new Socket(socket);
                await SendAsync("host.authenticated", new
                {
                    expiresInSeconds = TokenLifetimeSeconds,
                    heartbeatIntervalSeconds = 10,
                    serverTime = "2026-12-28T06:00:00Z",
                });
            }
        }
    }

    private async Task<SpecRequest?> ReadAsync(SslStream tls, int connection)
    {
        var head = new List<byte>();
        var one = new byte[1];
        while (head.Count < 4 || !(head[^4] == '\r' && head[^3] == '\n' && head[^2] == '\r' && head[^1] == '\n'))
        {
            if (await tls.ReadAsync(one, _stop.Token) == 0)
            {
                return null;
            }
            head.Add(one[0]);
        }
        var lines = Encoding.ASCII.GetString([.. head]).Split("\r\n", 2);
        var first = lines[0].Split(' ');
        var length = lines[1].Split("\r\n")
            .Where(line => line.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase))
            .Select(line => int.Parse(line.Split(':')[1], System.Globalization.CultureInfo.InvariantCulture))
            .FirstOrDefault();
        var body = new byte[length];
        await tls.ReadExactlyAsync(body, _stop.Token);
        return new SpecRequest(connection, first[0], first[1], lines[1], Encoding.UTF8.GetString(body));
    }

    private async Task WriteAsync(SslStream tls, SpecReply reply)
    {
        var body = Encoding.UTF8.GetBytes(reply.Body);
        var head = $"HTTP/1.1 {reply.Status} Spec\r\n"
            + (reply.Location is null ? "" : $"Location: {reply.Location}\r\n")
            + (reply.Status == 204 ? "" : $"Content-Type: application/json\r\nContent-Length: {body.Length}\r\n")
            + "\r\n";
        await tls.WriteAsync(Encoding.ASCII.GetBytes(head).Concat(body).ToArray(), _stop.Token);
    }

    public async ValueTask DisposeAsync()
    {
        await _stop.CancelAsync();
        _listener.Stop();
        foreach (var client in _clients)
        {
            client.Dispose();
        }
        _certificate.Dispose();
    }

    private sealed record Socket(WebSocket Value);
}

/// <summary>A network that answers with whatever the test says.</summary>
internal sealed class SpecNetwork(Func<IReadOnlyList<IPEndPoint>> answers) : IDiscovery
{
    private int _asked;

    public int Asked => _asked;

    public Task<IReadOnlyList<IPEndPoint>> AskAsync(CancellationToken cancellationToken)
    {
        Interlocked.Increment(ref _asked);
        return Task.FromResult(answers());
    }
}
