using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Xunit;

namespace Club.WindowsShared.Tests;

/// <summary>P2-16: finding the server (ADR 0023, 0027), from the acceptance criteria.</summary>
public sealed class SpecFindingTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static ServerFinder Finder(
        SpecAuthority authority,
        int port,
        IDiscovery network,
        string? fixedAddress = null,
        Func<string, IPAddress[]>? resolve = null) => new(
            SetupCode.Parse(SpecServer.CodeText(port)),
            fixedAddress,
            network,
            (name, _) => Task.FromResult(resolve?.Invoke(name) ?? []),
            authority.Trust());

    private static int DeadPort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }

    private static void AssertKeyNeverSent(SpecServer server) =>
        Assert.DoesNotContain(server.Requests, request => request.Everything.Contains(SpecServer.Key, StringComparison.Ordinal));

    [Fact]
    public void Rule01_the_server_proof_matches_the_contract_test_vector()
    {
        var folder = new DirectoryInfo(AppContext.BaseDirectory);
        while (folder is not null && !Directory.Exists(Path.Combine(folder.FullName, "packages", "contracts")))
        {
            folder = folder.Parent;
        }
        using var vector = JsonDocument.Parse(File.ReadAllText(Path.Combine(
            folder!.FullName, "packages", "contracts", "examples", "protocol", "proof-vector.json")));
        var root = vector.RootElement;
        var code = SetupCode.Parse(root.GetProperty("setupCode").GetString()!);
        var nonce = root.GetProperty("nonce").GetString()!;
        var proof = root.GetProperty("proof").GetString()!;

        Assert.Equal(root.GetProperty("keyId").GetString(), code.KeyId);
        Assert.Equal(proof, code.ProofFor(nonce));
        Assert.True(code.IsProof(nonce, proof));
        Assert.False(code.IsProof(SetupCode.NewNonce(), proof));
        Assert.Equal(proof, SpecServer.Proof(root.GetProperty("setupKey").GetString()!, nonce));
    }

    [Fact]
    public void The_setup_code_never_shows_its_key()
    {
        var code = SetupCode.Parse(SpecServer.CodeText(8443));
        Assert.DoesNotContain(SpecServer.Key, code.ToString(), StringComparison.Ordinal);
        Assert.Equal(443, SetupCode.Parse($"CLUB1:{SpecAuthority.Name}:{SpecServer.Key}").Port);

        foreach (var bad in new[] { $"CLUB2:a.test:{SpecServer.Key}", $"CLUB1::{SpecServer.Key}", $"CLUB1:a.test:0:{SpecServer.Key}", SpecServer.Key })
        {
            var error = Assert.Throws<ArgumentException>(() => SetupCode.Parse(bad));
            Assert.DoesNotContain(SpecServer.Key, error.ToString(), StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task The_network_answer_is_used_with_nothing_but_the_setup_code()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        var network = new SpecNetwork(() => [server.EndPoint]);

        var found = await Finder(authority, DeadPort(), network).FindAsync(Token);

        using var connection = Assert.IsType<VerifiedConnection>(found.Connection);
        Assert.Equal(server.EndPoint, connection.Server);
        Assert.Equal(1, network.Asked);
        Assert.Equal("/api/v1/devices/proof", Assert.Single(server.Requests).Path);
        AssertKeyNeverSent(server);
    }

    [Fact]
    public async Task With_no_network_answer_the_name_of_the_setup_code_is_tried()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        var asked = new List<string>();

        var found = await Finder(authority, server.EndPoint.Port, new SpecNetwork(() => []), resolve: name =>
        {
            asked.Add(name);
            return [IPAddress.Loopback];
        }).FindAsync(Token);

        using var connection = found.Connection;
        Assert.NotNull(connection);
        Assert.Equal([SpecAuthority.Name], asked);
    }

    [Fact]
    public async Task When_network_and_name_give_nothing_the_fixed_address_is_tried()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());

        var found = await Finder(
            authority,
            DeadPort(),
            new SpecNetwork(() => []),
            fixedAddress: $"127.0.0.1:{server.EndPoint.Port}",
            resolve: name => name == "127.0.0.1" ? [IPAddress.Loopback] : throw new SocketException((int)SocketError.HostNotFound))
            .FindAsync(Token);

        using var connection = found.Connection;
        Assert.NotNull(connection);
        Assert.Equal(server.EndPoint, connection.Server);
    }

    [Fact]
    public async Task Every_answer_is_tried_and_false_servers_are_passed_over()
    {
        using var authority = new SpecAuthority();
        using var stranger = new SpecAuthority();
        await using var untrusted = new SpecServer(stranger.Issue());
        await using var otherName = new SpecServer(authority.Issue("other.spec.test"));
        await using var expired = new SpecServer(authority.Issue(expired: true));
        await using var noKey = new SpecServer(authority.Issue()) { KnownKey = SpecServer.OtherKey };
        await using var liar = new SpecServer(authority.Issue())
        {
            Override = request => new SpecReply(200, $$"""{"proof":"{{SpecServer.Proof(SpecServer.OtherKey, "wrong")}}"}"""),
        };
        await using var real = new SpecServer(authority.Issue());
        var network = new SpecNetwork(() =>
        [
            new IPEndPoint(IPAddress.Loopback, DeadPort()), untrusted.EndPoint, otherName.EndPoint,
            expired.EndPoint, noKey.EndPoint, liar.EndPoint, real.EndPoint,
        ]);

        var found = await Finder(authority, DeadPort(), network).FindAsync(Token);

        using var connection = found.Connection;
        Assert.Equal(real.EndPoint, connection?.Server);
        Assert.Empty(untrusted.Requests);
        Assert.Empty(otherName.Requests);
        Assert.Empty(expired.Requests);
        AssertKeyNeverSent(noKey);
        AssertKeyNeverSent(liar);
    }

    [Theory]
    [InlineData("untrusted")]
    [InlineData("other name")]
    [InlineData("expired")]
    public async Task A_server_with_a_bad_certificate_is_sent_nothing(string fault)
    {
        using var authority = new SpecAuthority();
        using var stranger = new SpecAuthority();
        await using var server = new SpecServer(fault switch
        {
            "untrusted" => stranger.Issue(),
            "other name" => authority.Issue("127.0.0.1.spec.test"),
            _ => authority.Issue(expired: true),
        });

        var found = await Finder(authority, DeadPort(), new SpecNetwork(() => [server.EndPoint])).FindAsync(Token);

        Assert.Null(found.Connection);
        Assert.Contains(ServerRejection.Certificate, found.Rejections);
        Assert.Empty(server.Requests);
    }

    [Fact]
    public async Task A_redirect_of_the_proof_is_not_followed()
    {
        using var authority = new SpecAuthority();
        await using var target = new SpecServer(authority.Issue());
        await using var server = new SpecServer(authority.Issue())
        {
            Override = request => new SpecReply(307, "", $"https://127.0.0.1:{target.EndPoint.Port}{request.Target}"),
        };

        var found = await Finder(authority, DeadPort(), new SpecNetwork(() => [server.EndPoint])).FindAsync(Token);

        Assert.Null(found.Connection);
        Assert.Empty(target.Requests);
        AssertKeyNeverSent(server);
    }

    [Fact]
    public void There_is_no_public_switch_to_accept_a_bad_certificate()
    {
        var types = typeof(ServerFinder).Assembly.GetExportedTypes();
        var parameters = types
            .SelectMany(type => type.GetConstructors().SelectMany(c => c.GetParameters())
                .Concat(type.GetMethods().SelectMany(m => m.GetParameters())))
            .Select(parameter => parameter.ParameterType)
            .ToList();
        Assert.DoesNotContain(typeof(X509ChainPolicy), parameters);
        Assert.DoesNotContain(typeof(System.Net.Security.RemoteCertificateValidationCallback), parameters);
        Assert.DoesNotContain(
            types.SelectMany(type => type.GetProperties()).Select(property => property.Name),
            name => name.Contains("Certificate", StringComparison.OrdinalIgnoreCase)
                || name.Contains("Insecure", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task Discovery_asks_in_the_written_form_and_returns_every_good_answer()
    {
        using var responder = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        var to = (IPEndPoint)responder.Client.LocalEndPoint!;
        var discovery = new UdpDiscovery(() => [(IPAddress.Loopback, to)], TimeSpan.FromSeconds(2));
        var asking = discovery.AskAsync(Token);

        var question = await responder.ReceiveAsync(Token);
        Assert.InRange(question.Buffer.Length, 1, 200);
        using var document = JsonDocument.Parse(question.Buffer);
        var root = document.RootElement;
        Assert.Equal(["club", "nonce", "v"], root.EnumerateObject().Select(p => p.Name).Order());
        Assert.Equal("discover", root.GetProperty("club").GetString());
        Assert.Equal(1, root.GetProperty("v").GetInt32());
        var nonce = root.GetProperty("nonce").GetString()!;
        Assert.DoesNotContain(SpecServer.Key, nonce, StringComparison.Ordinal);

        foreach (var answer in new[]
        {
            "not json",
            "[]",
            "null",
            """{"club":"server"}""",
            """{"club":"server","v":1,"nonce":"someoneElsesNonceSomeoneElses12","port":1001}""",
            $$"""{"club":"discover","v":1,"nonce":"{{nonce}}","port":1002}""",
            $$"""{"club":"server","v":1,"nonce":"{{nonce}}","port":70000}""",
            $$"""{"club":"server","v":1,"nonce":"{{nonce}}","port":1003,"pad":"{{new string('x', 300)}}"}""",
            $$"""{"club":"server","v":1,"nonce":"{{nonce}}","port":8443}""",
            $$"""{"club":"server","v":1,"nonce":"{{nonce}}","port":9443,"added":"later"}""",
        })
        {
            await responder.SendAsync(Encoding.UTF8.GetBytes(answer), question.RemoteEndPoint, Token);
        }

        var found = await asking;
        Assert.Equal([8443, 9443], found.Select(end => end.Port).Order());
        Assert.All(found, end => Assert.Equal(IPAddress.Loopback, end.Address));
    }

    private static NetworkAdapter Adapter(string mac, params string[] addresses) =>
        new([.. addresses.Select(IPAddress.Parse)], PhysicalAddress.Parse(mac));

    [Theory]
    [InlineData("10.0.0.5", "3c:7c:3f:1a:2b:4c")]
    [InlineData("192.168.1.9", "02:00:00:aa:bb:cc")]
    [InlineData("10.0.0.99", null)]
    public void Only_the_adapter_carrying_the_connection_gives_the_mac(string local, string? expected)
    {
        NetworkAdapter[] adapters =
        [
            Adapter("02-00-00-AA-BB-CC", "192.168.1.9"),
            Adapter("3C-7C-3F-1A-2B-4C", "10.0.0.5", "fe80::1"),
        ];
        Assert.Equal(expected, NetworkAdapters.MacFor(IPAddress.Parse(local), adapters));
    }

    [Theory]
    [InlineData("00-00-00-00-00-00")]
    [InlineData("FF-FF-FF-FF-FF-FF")]
    [InlineData("01-00-5E-00-00-01")]
    public void An_address_the_server_refuses_is_not_used(string mac) =>
        Assert.Null(NetworkAdapters.MacFor(IPAddress.Parse("10.0.0.5"), [Adapter(mac, "10.0.0.5")]));

    [Fact]
    public void Back_off_grows_is_random_stays_bounded_and_resets()
    {
        var first = TimeSpan.FromSeconds(1);
        var max = TimeSpan.FromSeconds(30);
        var runs = Enumerable.Range(0, 20).Select(_ =>
        {
            var backoff = new Backoff(first, max);
            var waits = Enumerable.Range(0, 100).Select(_ => backoff.Next()).ToList();
            backoff.Reset();
            Assert.InRange(backoff.Next(), TimeSpan.Zero, first);
            return waits;
        }).ToList();

        Assert.All(runs.SelectMany(run => run), wait => Assert.InRange(wait, TimeSpan.FromMilliseconds(1), max));
        Assert.All(runs, run => Assert.True(run[10] > run[0]));
        Assert.True(runs.Select(run => run[10]).Distinct().Count() > 1, "200 PCs must not all wait the same");
    }

    [Fact]
    public void The_boot_id_is_the_same_within_a_run_and_new_at_the_next_start()
    {
        static Guid NextStart()
        {
            var context = new System.Runtime.Loader.AssemblyLoadContext("next start", isCollectible: true);
            try
            {
                var property = context.LoadFromAssemblyPath(typeof(BootId).Assembly.Location)
                    .GetType(typeof(BootId).FullName!, throwOnError: true)!
                    .GetProperty(nameof(BootId.Current))!;
                var first = (Guid)property.GetValue(null)!;
                Assert.Equal(first, (Guid)property.GetValue(null)!);
                return first;
            }
            finally
            {
                context.Unload();
            }
        }

        var run = BootId.Current;
        var next = NextStart();
        var afterThat = NextStart();

        Assert.Equal(run, BootId.Current);
        Assert.NotEqual(Guid.Empty, next);
        Assert.NotEqual(run, next);
        Assert.NotEqual(run, afterThat);
        Assert.NotEqual(next, afterThat);
    }
}
