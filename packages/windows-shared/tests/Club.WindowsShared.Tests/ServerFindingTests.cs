using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.Loader;
using System.Text;
using System.Text.Json;
using Club.Contracts;
using Xunit;

namespace Club.WindowsShared.Tests;

public sealed class ServerFindingTests : IDisposable
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private readonly TestAuthority _authority = new();

    public void Dispose() => _authority.Dispose();

    private sealed class Answers(params IPEndPoint[] servers) : IDiscovery
    {
        public int Asked { get; private set; }

        public Task<IReadOnlyList<IPEndPoint>> AskAsync(CancellationToken cancellationToken)
        {
            Asked++;
            return Task.FromResult<IReadOnlyList<IPEndPoint>>(servers);
        }
    }

    private readonly List<string> _resolved = [];

    private ServerFinder Finder(FakeClubServer target, IDiscovery discovery, IPAddress[]? dns = null, string? fixedAddress = null) => new(
        SetupCode.Parse($"CLUB1:club.test:{target.Port}:{FakeClubServer.Key}"),
        fixedAddress,
        discovery,
        (name, _) =>
        {
            _resolved.Add(name);
            return Task.FromResult(dns ?? throw new SocketException((int)SocketError.HostNotFound));
        },
        _authority.Trust());

    // --- setup code and proof ---

    [Fact]
    public void The_setup_code_and_the_proof_match_the_contracts_test_vector()
    {
        var folder = new DirectoryInfo(AppContext.BaseDirectory);
        while (folder is not null && !File.Exists(Path.Combine(folder.FullName, "global.json")))
        {
            folder = folder.Parent;
        }
        var vector = JsonDocument.Parse(File.ReadAllText(Path.Combine(
            folder!.FullName, "packages", "contracts", "examples", "protocol", "proof-vector.json"))).RootElement;
        string Text(string name) => vector.GetProperty(name).GetString()!;

        var code = SetupCode.Parse(Text("setupCode"));

        Assert.Equal("club.example.com", code.ServerName);
        Assert.Equal(443, code.Port);
        Assert.Equal(Text("keyId"), code.KeyId);
        Assert.Equal(Text("proof"), code.ProofFor(Text("nonce")));
        Assert.True(code.IsProof(Text("nonce"), Text("proof")));
        Assert.False(code.IsProof(Text("nonce") + "A", Text("proof")));
        Assert.DoesNotContain(Text("setupKey"), code.ToString(), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("")]
    [InlineData("CLUB2:club.test:{key}")]
    [InlineData("CLUB1:Club.Test:{key}")]
    [InlineData("CLUB1:club.test:0:{key}")]
    [InlineData("CLUB1:club.test:70000:{key}")]
    [InlineData("CLUB1:club.test/x:{key}")]
    [InlineData("CLUB1:club.test:{key}x")]
    [InlineData("CLUB1:club.test:{key}\n")]
    [InlineData("CLUB1:club.test:abc")]
    public void Anything_else_is_not_a_setup_code_and_is_not_repeated(string text)
    {
        var error = Assert.Throws<ArgumentException>(
            () => SetupCode.Parse(text.Replace("{key}", FakeClubServer.Key, StringComparison.Ordinal)));

        Assert.DoesNotContain(FakeClubServer.Key, error.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("192.168.1.10", "192.168.1.10", 443)]
    [InlineData("server.lan:8443", "server.lan", 8443)]
    [InlineData("[fd00::1]:444", "fd00::1", 444)]
    public void The_fixed_address_is_a_host_with_an_optional_port(string text, string host, int port) =>
        Assert.Equal((host, port), ServerFinder.ParseAddress(text, 443));

    [Theory]
    [InlineData("https://server.lan")]
    [InlineData("user@server.lan")]
    [InlineData("server.lan/path")]
    [InlineData("")]
    public void A_fixed_address_with_anything_more_is_refused(string text) =>
        Assert.Throws<ArgumentException>(() => ServerFinder.ParseAddress(text, 443));

    // --- order ---

    [Fact]
    public async Task The_answer_of_the_network_is_tried_first()
    {
        await using var server = new FakeClubServer(_authority);

        var search = await Finder(server, new Answers(server.Endpoint)).FindAsync(Token);

        using var connection = search.Connection;
        Assert.NotNull(connection);
        Assert.Empty(_resolved);
    }

    [Fact]
    public async Task Without_an_answer_the_name_in_the_setup_code_is_tried()
    {
        await using var server = new FakeClubServer(_authority);

        var search = await Finder(server, new Answers(), dns: [IPAddress.Loopback]).FindAsync(Token);

        using var connection = search.Connection;
        Assert.NotNull(connection);
        Assert.Equal(["club.test"], _resolved);
    }

    [Fact]
    public async Task Then_the_fixed_address_of_the_image_is_tried()
    {
        await using var server = new FakeClubServer(_authority);

        var search = await Finder(server, new Answers(), fixedAddress: $"127.0.0.1:{server.Port}").FindAsync(Token);

        using var connection = search.Connection;
        Assert.NotNull(connection);
        Assert.Equal(server.Endpoint, connection.Server);
        Assert.Equal(["club.test"], _resolved);
    }

    // --- acceptance of a server ---

    private static void GotNothingButTheQuestion(FakeClubServer server)
    {
        Assert.All(server.Paths, path => Assert.Equal("/api/v1/devices/proof", path));
        Assert.All(server.Requests, request =>
        {
            Assert.DoesNotContain(FakeClubServer.Key, request.Path + request.Body, StringComparison.Ordinal);
            Assert.Null(request.Authorization);
        });
    }

    [Fact]
    public async Task False_servers_are_passed_over_and_only_the_real_one_is_used()
    {
        using var other = new TestAuthority();
        await using var untrusted = new FakeClubServer(other);
        await using var wrongName = new FakeClubServer(_authority, "evil.test");
        await using var noKey = new FakeClubServer(_authority) { KnowsKey = false };
        await using var otherClub = new FakeClubServer(_authority)
        {
            KnownCode = SetupCode.Parse($"CLUB1:club.test:{new string('B', 42)}A"),
        };
        await using var real = new FakeClubServer(_authority);

        var search = await Finder(real, new Answers(
            untrusted.Endpoint, wrongName.Endpoint, noKey.Endpoint, otherClub.Endpoint, real.Endpoint)).FindAsync(Token);

        using var connection = search.Connection;
        Assert.Equal(real.Endpoint, connection!.Server);
        // A bad certificate ends the handshake: the server never sees a request.
        Assert.Empty(untrusted.Requests);
        Assert.Empty(wrongName.Requests);
        GotNothingButTheQuestion(noKey);
        GotNothingButTheQuestion(otherClub);
    }

    [Theory]
    [InlineData("untrusted", ServerRejection.Certificate)]
    [InlineData("wrong name", ServerRejection.Certificate)]
    [InlineData("no key", ServerRejection.Proof)]
    [InlineData("other club", ServerRejection.SetupKeyRefused)]
    public async Task A_false_server_alone_is_not_used(string kind, ServerRejection why)
    {
        using var other = new TestAuthority();
        await using var server = new FakeClubServer(
            kind == "untrusted" ? other : _authority, kind == "wrong name" ? "evil.test" : "club.test")
        {
            KnowsKey = kind != "no key",
        };
        if (kind == "other club")
        {
            server.KnownCode = SetupCode.Parse($"CLUB1:club.test:{new string('B', 42)}A");
        }

        var search = await Finder(server, new Answers(server.Endpoint)).FindAsync(Token);

        Assert.Null(search.Connection);
        Assert.Contains(why, search.Rejections);
        GotNothingButTheQuestion(server);
    }

    [Theory]
    [InlineData(204, "")]
    [InlineData(200, "null")]
    [InlineData(200, "{}")]
    [InlineData(200, "{\"proof\":null}")]
    public async Task An_empty_proof_answer_is_a_proof_rejection(int status, string body)
    {
        await using var server = new FakeClubServer(_authority) { Override = _ => (status, "", body) };

        var search = await Finder(server, new Answers(server.Endpoint)).FindAsync(Token);

        Assert.Null(search.Connection);
        Assert.Contains(ServerRejection.Proof, search.Rejections);
    }

    private sealed class Broken : IDiscovery
    {
        public Task<IReadOnlyList<IPEndPoint>> AskAsync(CancellationToken cancellationToken) =>
            throw new InvalidOperationException("no network");
    }

    [Fact]
    public async Task A_discovery_that_fails_counts_as_no_answers()
    {
        await using var server = new FakeClubServer(_authority);

        var search = await Finder(server, new Broken(), dns: [IPAddress.Loopback]).FindAsync(Token);

        using var connection = search.Connection;
        Assert.NotNull(connection);
    }

    [Fact]
    public async Task One_address_gets_only_two_answers()
    {
        using var helper = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        var to = (IPEndPoint)helper.Client.LocalEndPoint!;
        var answering = Task.Run(async () =>
        {
            var question = await helper.ReceiveAsync(Token);
            var nonce = JsonSerializer.Deserialize<DiscoveryQuestion>(question.Buffer, ContractJson.Options)!.Nonce;
            for (var port = 1000; port < 1040; port++)
            {
                var text = $"{{\"club\":\"server\",\"v\":1,\"nonce\":\"{nonce}\",\"port\":{port}}}";
                await helper.SendAsync(Encoding.UTF8.GetBytes(text), question.RemoteEndPoint, Token);
            }
        }, Token);

        var found = await new UdpDiscovery(() => [(IPAddress.Loopback, to)], TimeSpan.FromSeconds(1)).AskAsync(Token);
        await answering;

        Assert.Equal(UdpDiscovery.MaxAnswersPerAddress, found.Count);
    }

    [Fact]
    public void Warnings_stay_until_they_are_marked_as_sent()
    {
        var log = new HostLogBuffer(TimeProvider.System);
        log.Add(HostLogLevel.Warning, "one");

        var first = log.Peek();
        Assert.Equal("one", Assert.Single(log.Peek().Entries).Message);
        log.Add(HostLogLevel.Warning, "two");
        log.Remove(first);

        Assert.Equal("two", Assert.Single(log.Take()).Message);
    }

    [Fact]
    public async Task A_redirect_is_not_followed()
    {
        await using var target = new FakeClubServer(_authority);
        await using var server = new FakeClubServer(_authority)
        {
            Override = _ => (307, $"Location: https://club.test:{target.Port}/api/v1/devices/proof\r\n", ""),
        };

        var search = await Finder(server, new Answers(server.Endpoint)).FindAsync(Token);

        Assert.Null(search.Connection);
        Assert.Empty(target.Requests);
    }

    [Fact]
    public async Task Hello_and_token_go_over_the_one_connection_that_passed_the_checks()
    {
        await using var server = new FakeClubServer(_authority);
        var search = await Finder(server, new Answers(server.Endpoint)).FindAsync(Token);
        using var connection = search.Connection!;

        await connection.HelloAsync("3c:7c:3f:1a:2b:4c", "2.0.0", "PC-07", Token);
        await connection.CreateTokenAsync("3c:7c:3f:1a:2b:4c", Guid.NewGuid(), "2.0.0", Token);

        Assert.Equal(3, server.Requests.Count);
        Assert.Single(server.Requests.Select(request => request.Connection).Distinct());
        Assert.Contains(FakeClubServer.Key, server.Requests.Last().Body, StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_connection_that_closed_is_not_replaced_without_checking_again()
    {
        await using var server = new FakeClubServer(_authority);
        server.Override = request => request.Path.Contains("proof", StringComparison.Ordinal)
            ? null
            : (200, "Connection: close\r\n", "{}");
        var search = await Finder(server, new Answers(server.Endpoint)).FindAsync(Token);
        using var connection = search.Connection!;
        await Assert.ThrowsAnyAsync<Exception>(
            () => connection.HelloAsync("3c:7c:3f:1a:2b:4c", "2.0.0", null, Token));

        await Assert.ThrowsAnyAsync<HttpRequestException>(
            () => connection.HelloAsync("3c:7c:3f:1a:2b:4c", "2.0.0", null, Token));

        Assert.Equal(2, server.Requests.Count);
    }

    // --- discovery over UDP, on this computer only ---

    [Fact]
    public async Task Discovery_takes_every_good_answer_and_ignores_the_rest()
    {
        using var helper = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        var to = (IPEndPoint)helper.Client.LocalEndPoint!;
        var answering = Task.Run(async () =>
        {
            var question = await helper.ReceiveAsync(Token);
            var asked = JsonSerializer.Deserialize<DiscoveryQuestion>(question.Buffer, ContractJson.Options)!;
            Assert.Equal("discover", asked.Club);
            Assert.True(question.Buffer.Length <= DeviceProtocol.MaxDiscoveryBytes);
            string Answer(string nonce, int port, string extra = "") =>
                $"{{\"club\":\"server\",\"v\":1,\"nonce\":\"{nonce}\",\"port\":{port}{extra}}}";
            foreach (var text in new[]
            {
                "not json",
                Answer("yMfGxcTDwsHAv769vLu6ubi3trW0s7Kx", 1111),
                Answer(asked.Nonce, 0),
                Answer(asked.Nonce, 2222, $",\"pad\":\"{new string('x', 300)}\""),
                Answer(asked.Nonce, 8443),
                Answer(asked.Nonce, 8443),
                Answer(asked.Nonce, 9443),
            })
            {
                await helper.SendAsync(Encoding.UTF8.GetBytes(text), question.RemoteEndPoint, Token);
            }
        }, Token);
        var discovery = new UdpDiscovery(() => [(IPAddress.Loopback, to)], TimeSpan.FromSeconds(1));

        var found = await discovery.AskAsync(Token);
        await answering;

        Assert.Equal([new IPEndPoint(IPAddress.Loopback, 8443), new IPEndPoint(IPAddress.Loopback, 9443)], found);
    }

    // --- MAC address ---

    private static NetworkAdapter Adapter(string address, string mac) =>
        new([IPAddress.Parse(address)], PhysicalAddress.Parse(mac));

    [Theory]
    [InlineData("192.168.1.20", "3c:7c:3f:1a:2b:4c")]
    [InlineData("10.0.0.5", "00:11:22:33:44:55")]
    [InlineData("::ffff:10.0.0.5", "00:11:22:33:44:55")]
    public void Only_the_adapter_carrying_the_connection_is_named(string local, string mac)
    {
        var adapters = new[] { Adapter("192.168.1.20", "3C-7C-3F-1A-2B-4C"), Adapter("10.0.0.5", "00-11-22-33-44-55") };

        Assert.Equal(mac, NetworkAdapters.MacFor(IPAddress.Parse(local), adapters));
    }

    [Theory]
    [InlineData("00-00-00-00-00-00")]
    [InlineData("FF-FF-FF-FF-FF-FF")]
    [InlineData("01-00-5E-00-00-01")]
    [InlineData("00-11-22-33-44-55-66-77")]
    public void An_address_the_server_would_refuse_is_not_sent(string mac) =>
        Assert.Null(NetworkAdapters.MacFor(IPAddress.Loopback, [Adapter("127.0.0.1", mac)]));

    [Fact]
    public void No_adapter_no_address() =>
        Assert.Null(NetworkAdapters.MacFor(IPAddress.Loopback, []));

    // --- back-off, boot id, buffered warnings ---

    [Fact]
    public void Waits_grow_to_a_limit_and_are_random()
    {
        var backoff = new Backoff(TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(30), new Random(1));

        var waits = Enumerable.Range(0, 100).Select(_ => backoff.Next()).ToList();

        Assert.InRange(waits[0].TotalSeconds, 0.5, 1);
        Assert.InRange(waits[2].TotalSeconds, 2, 4);
        Assert.All(waits.Skip(10), wait => Assert.InRange(wait.TotalSeconds, 15, 30));
        Assert.True(waits.Skip(10).Distinct().Count() > 50);
        Assert.InRange(backoff.Next(TimeSpan.FromSeconds(10)).TotalSeconds, 5, 10);
        backoff.Reset();
        Assert.InRange(backoff.Next().TotalSeconds, 0.5, 1);
    }

    [Fact]
    public void Every_start_gets_a_new_boot_id_in_the_same_Windows_boot_too()
    {
        var starts = Enumerable.Range(0, 3).Select(_ => BootIdOfAnotherStart()).Append(BootId.Current).ToList();

        Assert.DoesNotContain(Guid.Empty, starts);
        Assert.Equal(starts.Count, starts.Distinct().Count());
    }

    [Fact]
    public void One_run_reads_the_same_boot_id_every_time()
    {
        var first = BootId.Current;

        Assert.All(Enumerable.Range(0, 100), _ => Assert.Equal(first, BootId.Current));
    }

    /// <summary>A separate load of the assembly has its own statics, as a new process does.</summary>
    private static Guid BootIdOfAnotherStart()
    {
        var context = new AssemblyLoadContext("another start", isCollectible: true);
        try
        {
            var assembly = context.LoadFromAssemblyPath(typeof(BootId).Assembly.Location);
            var property = assembly.GetType(typeof(BootId).FullName!, throwOnError: true)!.GetProperty(nameof(BootId.Current))!;
            return (Guid)property.GetValue(null)!;
        }
        finally
        {
            context.Unload();
        }
    }

    [Fact]
    public void Warnings_are_kept_briefly_bounded_and_without_secrets()
    {
        var log = new HostLogBuffer(TimeProvider.System);
        var token = "eyJaaaaaaaaaaaa.eyJaaaaaaaaaaaa.aaa";
        log.Add(HostLogLevel.Error, $"key {FakeClubServer.Key} code CLUB1:club.test:{FakeClubServer.Key} {token} Bearer abc");
        log.Add(HostLogLevel.Warning, "same");
        log.Add(HostLogLevel.Warning, "same");

        var entries = log.Take();

        Assert.Equal(2, entries.Count);
        Assert.Equal("key [removed] code [removed] [removed] [removed]", entries[0].Message);
        Assert.Empty(log.Take());

        for (var i = 0; i < 100; i++)
        {
            log.Add(HostLogLevel.Warning, $"{i} {string.Concat(Enumerable.Repeat("long ", 200))}");
        }
        var all = new List<HostLogEntryInput>();
        while (log.Take() is { Count: > 0 } batch)
        {
            Assert.True(batch.Count <= HostLogBuffer.MaxEntriesPerMessage);
            all.AddRange(batch);
        }
        Assert.Equal(HostLogBuffer.Capacity, all.Count);
        Assert.StartsWith("50 ", all[0].Message, StringComparison.Ordinal);
        Assert.All(all, entry => Assert.Equal(HostLogBuffer.MaxMessageLength, entry.Message.Length));
    }
}
