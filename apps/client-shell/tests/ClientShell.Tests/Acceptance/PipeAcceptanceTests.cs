// Acceptance tests for P1-30: the named pipe between the UI and the service.
// They speak the wire format themselves (4-byte little-endian length + JSON) instead of
// reusing the product's framing, so that a change of the format is noticed.
using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using ClientShell.Core;
using ClientShell.Ipc;
using Xunit;

namespace ClientShell.Tests.Acceptance;

public class PipeAcceptanceTests
{
    private const int Limit = 4096;
    private const string Id = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;
    private static readonly SecurityIdentifier Stranger = new("S-1-5-21-2000000001-2000000002-2000000003-1107");

    private readonly ConcurrentQueue<PipeRefusal> _refusals = new();

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static string NewName() => "club-accept-" + Guid.NewGuid().ToString("N");

    private static string Ping(int v = 1, string type = "ping", string id = Id) =>
        $$"""{"v":{{v}},"type":"{{type}}","id":"{{id}}"}""";

    private PipeServer Serve(string name, SecurityIdentifier? client = null, int connections = 2, int timeoutMs = 5000)
    {
        var server = new PipeServer(
            new PipeServerOptions
            {
                PipeName = name,
                ServiceAccount = Me,
                ClientAccount = client ?? Me,
                MaxConnections = connections,
                ExchangeTimeout = TimeSpan.FromMilliseconds(timeoutMs),
            },
            _refusals.Enqueue);
        server.Start();
        return server;
    }

    private static Task<ServiceLinkState> ClientPing(string name, SecurityIdentifier? expected = null, int timeoutMs = 10000) =>
        new PipeClient(new PipeClientOptions
        {
            PipeName = name,
            ExpectedServiceAccount = expected ?? Me,
            Timeout = TimeSpan.FromMilliseconds(timeoutMs),
        }).PingAsync(Token);

    private static async Task<NamedPipeClientStream> Raw(string name)
    {
        var pipe = new NamedPipeClientStream(
            ".", name, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification);
        await pipe.ConnectAsync(10000, Token);
        return pipe;
    }

    private static byte[] Header(uint length)
    {
        var header = new byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(header, length);
        return header;
    }

    private static byte[] Frame(byte[] body) => [.. Header((uint)body.Length), .. body];

    private static byte[] Frame(string json) => Frame(Encoding.UTF8.GetBytes(json));

    /// <returns>Everything the server sends before it closes, or before 15 seconds pass (then it throws).</returns>
    private static async Task<byte[]> Receive(Stream pipe, int atMost = 4 + Limit)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(Token);
        limit.CancelAfter(TimeSpan.FromSeconds(15));
        var buffer = new byte[atMost];
        var total = 0;
        try
        {
            var wanted = 4;
            while (total < wanted)
            {
                var read = await pipe.ReadAsync(buffer.AsMemory(total), limit.Token);
                if (read == 0)
                {
                    break;
                }
                total += read;
                if (total >= 4)
                {
                    wanted = 4 + (int)BinaryPrimitives.ReadUInt32LittleEndian(buffer);
                }
            }
        }
        catch (IOException)
        {
            // Closed by the server.
        }
        return buffer[..total];
    }

    private async Task<PipeRefusal> FirstRefusal()
    {
        for (var i = 0; i < 400 && _refusals.IsEmpty; i++)
        {
            await Task.Delay(25, Token);
        }
        Assert.True(_refusals.TryPeek(out var refusal), "The server recorded no refusal.");
        return refusal;
    }

    private static void AssertPong(byte[] answer, Guid id)
    {
        Assert.True(answer.Length > 4, "No answer.");
        Assert.Equal(answer.Length - 4, (int)BinaryPrimitives.ReadUInt32LittleEndian(answer));
        using var json = JsonDocument.Parse(answer.AsMemory(4));
        Assert.Equal(["id", "type", "v"], json.RootElement.EnumerateObject().Select(p => p.Name).Order());
        Assert.Equal(1, json.RootElement.GetProperty("v").GetInt32());
        Assert.Equal("pong", json.RootElement.GetProperty("type").GetString());
        Assert.Equal(id, json.RootElement.GetProperty("id").GetGuid());
    }

    // ---- criterion 2: one versioned ping ----

    [Fact]
    public async Task P1_30_a_version_1_ping_is_answered_with_a_pong_carrying_the_same_id()
    {
        var name = NewName();
        await using var server = Serve(name);
        await using var pipe = await Raw(name);

        await pipe.WriteAsync(Frame(Ping()), Token);

        AssertPong(await Receive(pipe), Guid.Parse(Id));
    }

    [Fact]
    public async Task P1_30_a_ping_of_exactly_4096_bytes_is_answered()
    {
        var name = NewName();
        await using var server = Serve(name);
        await using var pipe = await Raw(name);

        await pipe.WriteAsync(Frame(Ping() + new string(' ', Limit - Ping().Length)), Token);

        AssertPong(await Receive(pipe), Guid.Parse(Id));
    }

    [Fact]
    public async Task P1_30_a_ping_that_arrives_byte_by_byte_is_answered()
    {
        var name = NewName();
        await using var server = Serve(name);
        await using var pipe = await Raw(name);

        foreach (var one in Frame(Ping()))
        {
            await pipe.WriteAsync(new[] { one }, Token);
        }

        AssertPong(await Receive(pipe), Guid.Parse(Id));
    }

    [Fact]
    public async Task P1_30_a_connection_carries_only_one_exchange()
    {
        var name = NewName();
        await using var server = Serve(name, timeoutMs: 700);
        await using var pipe = await Raw(name);
        await pipe.WriteAsync(Frame(Ping()), Token);
        AssertPong(await Receive(pipe), Guid.Parse(Id));

        try
        {
            await pipe.WriteAsync(Frame(Ping()), Token);
        }
        catch (IOException)
        {
            return; // Already closed.
        }

        Assert.Empty(await Receive(pipe));
    }

    [Fact]
    public async Task P1_30_many_pings_at_once_are_all_answered()
    {
        var name = NewName();
        await using var server = Serve(name, connections: 4);

        var states = await Task.WhenAll(Enumerable.Range(0, 40).Select(_ => Task.Run(() => ClientPing(name, timeoutMs: 20000), Token)));

        Assert.All(states, state => Assert.Equal(ServiceLinkState.Connected, state));
    }

    [Fact]
    public async Task P1_30_the_ui_reconnects_after_the_service_restarts()
    {
        var name = NewName();
        await using (Serve(name))
        {
            Assert.Equal(ServiceLinkState.Connected, await ClientPing(name));
        }

        Assert.Equal(ServiceLinkState.Unavailable, await ClientPing(name, timeoutMs: 300));

        await using var again = Serve(name);
        Assert.Equal(ServiceLinkState.Connected, await ClientPing(name));
    }

    [Fact]
    public async Task P1_30_stopping_the_service_does_not_wait_for_a_silent_client()
    {
        var name = NewName();
        var server = Serve(name, timeoutMs: 60000);
        await using var silent = await Raw(name);

        await server.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10), Token);
    }

    // ---- criterion 3: unknown and oversized messages are refused ----

    public static TheoryData<string, PipeRefusal> RefusedBodies => new()
    {
        { Ping(v: 0), PipeRefusal.WrongVersion },
        { Ping(v: 2), PipeRefusal.WrongVersion },
        { Ping(v: -1), PipeRefusal.WrongVersion },
        { Ping(type: "unlock"), PipeRefusal.UnknownType },
        { Ping(type: "shutdown"), PipeRefusal.UnknownType },
        { Ping(type: "pong"), PipeRefusal.UnknownType },
        { Ping(type: "PING"), PipeRefusal.UnknownType },
        { Ping(type: "ping "), PipeRefusal.UnknownType },
        { Ping(type: ""), PipeRefusal.UnknownType },
        { $$"""{"v":1,"type":"ping","id":"{{Id}}","command":"calc.exe"}""", PipeRefusal.Malformed },
        { $$"""{"v":1,"type":"unlock","type":"ping","id":"{{Id}}"}""", PipeRefusal.Malformed },
        { $$"""{"V":1,"Type":"ping","Id":"{{Id}}"}""", PipeRefusal.Malformed },
        { $$"""{"v":"1","type":"ping","id":"{{Id}}"}""", PipeRefusal.Malformed },
        { $$"""{"v":1.5,"type":"ping","id":"{{Id}}"}""", PipeRefusal.Malformed },
        { $$"""{"v":99999999999,"type":"ping","id":"{{Id}}"}""", PipeRefusal.Malformed },
        { $$"""{"v":1,"type":null,"id":"{{Id}}"}""", PipeRefusal.Malformed },
        { $$"""{"v":1,"type":5,"id":"{{Id}}"}""", PipeRefusal.Malformed },
        { $$"""{"type":"ping","id":"{{Id}}"}""", PipeRefusal.Malformed },
        { $$"""{"v":1,"id":"{{Id}}"}""", PipeRefusal.Malformed },
        { """{"v":1,"type":"ping"}""", PipeRefusal.Malformed },
        { Ping(id: "not-a-guid"), PipeRefusal.Malformed },
        { """{"v":1,"type":"ping","id":{"a":{"b":{}}}}""", PipeRefusal.Malformed },
        { Ping() + Ping(), PipeRefusal.Malformed },
        { $"[{Ping()}]", PipeRefusal.Malformed },
        { "null", PipeRefusal.Malformed },
        { "{}", PipeRefusal.Malformed },
        { "ping", PipeRefusal.Malformed },
        { "    ", PipeRefusal.Malformed },
        { new string('[', Limit), PipeRefusal.Malformed },
    };

    [Theory]
    [MemberData(nameof(RefusedBodies))]
    public async Task P1_30_the_message_is_refused_and_the_service_keeps_answering(string body, PipeRefusal reason)
    {
        var name = NewName();
        await using var server = Serve(name, connections: 1);

        await AssertRefused(name, Frame(body), reason);
    }

    [Fact]
    public Task P1_30_bytes_that_are_not_utf8_are_refused()
    {
        var name = NewName();
        return WithServer(name, () => AssertRefused(name, Frame(new byte[] { 0xff, 0xfe, 0x00, 0x81 }), PipeRefusal.Malformed));
    }

    [Theory]
    [InlineData(0u, PipeRefusal.Malformed)]
    [InlineData(4097u, PipeRefusal.Oversized)]
    [InlineData(1048576u, PipeRefusal.Oversized)]
    [InlineData(0x80000000u, PipeRefusal.Oversized)]
    [InlineData(uint.MaxValue, PipeRefusal.Oversized)]
    public Task P1_30_a_length_outside_1_to_4096_is_refused_before_any_body(uint length, PipeRefusal reason)
    {
        var name = NewName();
        return WithServer(name, () => AssertRefused(name, Header(length), reason));
    }

    [Fact]
    public async Task P1_30_an_oversized_message_sent_in_full_is_not_answered()
    {
        var name = NewName();
        await using var server = Serve(name, connections: 1);
        await using (var pipe = await Raw(name))
        {
            var send = pipe.WriteAsync(Frame(Ping() + new string(' ', Limit)), Token).AsTask();
            Assert.Empty(await Receive(pipe));
            await Record.ExceptionAsync(() => send);
        }

        Assert.Equal(PipeRefusal.Oversized, await FirstRefusal());
        Assert.Equal(ServiceLinkState.Connected, await ClientPing(name));
    }

    [Theory]
    [InlineData(2)]
    [InlineData(4)]
    [InlineData(20)]
    public async Task P1_30_a_message_cut_short_by_the_client_leaving_does_not_harm_the_service(int sent)
    {
        var name = NewName();
        await using var server = Serve(name, connections: 1);
        await using (var pipe = await Raw(name))
        {
            await pipe.WriteAsync(Frame(Ping()).AsMemory(0, sent), Token);
        }

        await FirstRefusal();
        Assert.Equal(ServiceLinkState.Connected, await ClientPing(name));
    }

    [Theory]
    [InlineData(0)]
    [InlineData(2)]
    [InlineData(20)]
    public async Task P1_30_a_client_that_stops_sending_times_out(int sent)
    {
        var name = NewName();
        await using var server = Serve(name, connections: 1, timeoutMs: 300);
        await using var pipe = await Raw(name);
        if (sent > 0)
        {
            await pipe.WriteAsync(Frame(Ping()).AsMemory(0, sent), Token);
        }

        Assert.Empty(await Receive(pipe));
        Assert.Equal(PipeRefusal.TimedOut, await FirstRefusal());
        Assert.Equal(ServiceLinkState.Connected, await ClientPing(name));
    }

    [Fact]
    public async Task P1_30_clients_holding_every_connection_only_block_until_the_time_limit()
    {
        var name = NewName();
        await using var server = Serve(name, connections: 2, timeoutMs: 1500);
        await using var one = await Raw(name);
        await using var two = await Raw(name);

        Assert.Equal(ServiceLinkState.Unavailable, await ClientPing(name, timeoutMs: 300));
        Assert.Equal(ServiceLinkState.Connected, await ClientPing(name));
    }

    // ---- criterion 3: other users ----

    [Fact]
    public async Task P1_30_a_ping_from_an_account_other_than_the_ui_account_gets_no_answer()
    {
        var name = NewName();
        await using var server = Serve(name, client: Stranger);
        await using var pipe = await Raw(name); // This account is the service account, so it may open the pipe.

        await pipe.WriteAsync(Frame(Ping()), Token);

        Assert.Empty(await Receive(pipe));
        Assert.Equal(PipeRefusal.OtherUser, await FirstRefusal());
    }

    [Fact]
    public async Task P1_30_an_account_the_access_list_does_not_name_cannot_open_the_pipe()
    {
        var name = NewName();
        var security = PipeServer.BuildSecurity(Stranger, Stranger);
        security.SetOwner(Me);
        await using var server = FakeServer(name, security);

        await Assert.ThrowsAsync<UnauthorizedAccessException>(async () => await Raw(name));
    }

    // A real connection from a network logon needs a second computer: over loopback Windows
    // hands out the local logon. So only the rule itself is checked here.
    [Fact]
    public void P1_30_the_access_list_denies_network_logons_everything()
    {
        var network = new SecurityIdentifier(WellKnownSidType.NetworkSid, null);
        var rule = Assert.Single(
            PipeServer.BuildSecurity(Me, Stranger)
                .GetAccessRules(true, true, typeof(SecurityIdentifier))
                .Cast<PipeAccessRule>(),
            r => r.IdentityReference.Equals(network));

        Assert.Equal(AccessControlType.Deny, rule.AccessControlType);
        Assert.True(rule.PipeAccessRights.HasFlag(
            PipeAccessRights.ReadData | PipeAccessRights.WriteData | PipeAccessRights.CreateNewInstance));
    }

    [Theory]
    [InlineData(WellKnownSidType.InteractiveSid)]
    [InlineData(WellKnownSidType.NetworkSid)]
    public void P1_30_a_logon_group_cannot_be_named_as_the_ui_account(WellKnownSidType group) =>
        Assert.Throws<ArgumentException>(() => new PipeServer(new PipeServerOptions
        {
            ServiceAccount = Me,
            ClientAccount = new SecurityIdentifier(group, null),
        }));

    // ---- criterion 3: the name cannot be taken over ----

    [Theory]
    [InlineData(1)]
    [InlineData(NamedPipeServerStream.MaxAllowedServerInstances)]
    public async Task P1_30_the_service_refuses_to_start_on_a_squatted_pipe_name(int squatterInstances)
    {
        var name = NewName();
        await using var squatter = new NamedPipeServerStream(name, PipeDirection.InOut, squatterInstances);

        var error = Record.Exception(() => { _ = Serve(name); });

        Assert.True(error is UnauthorizedAccessException or IOException, $"Started, or failed oddly: {error}");
    }

    [Fact]
    public async Task P1_30_a_second_service_cannot_share_the_name_even_after_refusals()
    {
        var name = NewName();
        await using var server = Serve(name, connections: 1);
        for (var i = 0; i < 20; i++)
        {
            await using var pipe = await Raw(name);
        }

        Assert.Throws<UnauthorizedAccessException>(() => Serve(name));
        Assert.Equal(ServiceLinkState.Connected, await ClientPing(name));
        Assert.False(server.Completion.IsCompleted);
    }

    [Fact]
    public async Task P1_30_the_ui_sends_nothing_to_a_pipe_owned_by_another_account()
    {
        var name = NewName();
        await using var fake = FakeServer(name);
        var received = ReadAll(fake);

        Assert.Equal(ServiceLinkState.Untrusted, await ClientPing(name, expected: Stranger));
        Assert.Empty(await received.WaitAsync(TimeSpan.FromSeconds(10), Token));
    }

    // ---- criterion 2: the UI does not believe a wrong answer ----

    [Theory]
    [InlineData("good", ServiceLinkState.Connected)]
    [InlineData("other-id", ServiceLinkState.BadAnswer)]
    [InlineData("version-2", ServiceLinkState.BadAnswer)]
    [InlineData("echoed-ping", ServiceLinkState.BadAnswer)]
    [InlineData("extra-field", ServiceLinkState.BadAnswer)]
    [InlineData("garbage", ServiceLinkState.BadAnswer)]
    [InlineData("oversized", ServiceLinkState.BadAnswer)]
    [InlineData("zero-length", ServiceLinkState.BadAnswer)]
    [InlineData("cut-short", ServiceLinkState.BadAnswer)]
    [InlineData("hang-up", ServiceLinkState.Rejected)]
    [InlineData("silence", ServiceLinkState.Rejected)]
    public async Task P1_30_the_ui_reports_what_the_answer_was_worth(string answer, ServiceLinkState expected)
    {
        var name = NewName();
        await using var fake = FakeServer(name);
        var serving = Task.Run(
            async () =>
            {
                await fake.WaitForConnectionAsync(Token);
                var header = new byte[4];
                await fake.ReadExactlyAsync(header, Token);
                var body = new byte[BinaryPrimitives.ReadUInt32LittleEndian(header)];
                await fake.ReadExactlyAsync(body, Token);
                using var ping = JsonDocument.Parse(body);
                Assert.Equal(1, ping.RootElement.GetProperty("v").GetInt32());
                Assert.Equal("ping", ping.RootElement.GetProperty("type").GetString());
                var id = ping.RootElement.GetProperty("id").GetGuid().ToString();
                var pong = Ping(type: "pong", id: id);
                byte[]? reply = answer switch
                {
                    "good" => Frame(pong),
                    "other-id" => Frame(Ping(type: "pong", id: Guid.NewGuid().ToString())),
                    "version-2" => Frame(Ping(v: 2, type: "pong", id: id)),
                    "echoed-ping" => Frame(body),
                    "extra-field" => Frame(pong[..^1] + ""","x":1}"""),
                    "garbage" => Frame("hello"),
                    "oversized" => Header(uint.MaxValue),
                    "zero-length" => Header(0),
                    "cut-short" => Frame(pong)[..10],
                    _ => null,
                };
                if (reply is not null)
                {
                    await fake.WriteAsync(reply, Token);
                }
                if (answer is "hang-up" or "cut-short")
                {
                    if (answer == "cut-short")
                    {
                        fake.WaitForPipeDrain();
                    }
                    fake.Disconnect();
                }
            },
            Token);

        var state = await ClientPing(name, timeoutMs: answer == "silence" ? 500 : 10000);
        await serving;

        Assert.Equal(expected, state);
    }

    private async Task WithServer(string name, Func<Task> test)
    {
        await using var server = Serve(name, connections: 1);
        await test();
    }

    private async Task AssertRefused(string name, byte[] sent, PipeRefusal reason)
    {
        await using (var pipe = await Raw(name))
        {
            await pipe.WriteAsync(sent, Token);
            Assert.Empty(await Receive(pipe));
        }

        Assert.Equal(reason, await FirstRefusal());
        Assert.Equal(ServiceLinkState.Connected, await ClientPing(name));
    }

    private static NamedPipeServerStream FakeServer(string name, PipeSecurity? security = null)
    {
        if (security is null)
        {
            // An elevated process would otherwise make the Administrators group the owner.
            security = new PipeSecurity();
            security.AddAccessRule(new PipeAccessRule(Me, PipeAccessRights.FullControl, AccessControlType.Allow));
            security.SetOwner(Me);
        }
        return NamedPipeServerStreamAcl.Create(
            name,
            PipeDirection.InOut,
            1,
            PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous | PipeOptions.FirstPipeInstance,
            8192,
            8192,
            security);
    }

    private static async Task<byte[]> ReadAll(NamedPipeServerStream fake)
    {
        await fake.WaitForConnectionAsync(Token);
        using var received = new MemoryStream();
        try
        {
            await fake.CopyToAsync(received, Token);
        }
        catch (IOException)
        {
            // The client left.
        }
        return received.ToArray();
    }
}
