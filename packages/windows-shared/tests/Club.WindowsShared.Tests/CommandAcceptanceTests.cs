// P2-21 "Commands on the PC", over the host socket: what the contract's host.command and command_result
// look like on the wire.
using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Club.Contracts;
using Xunit;

namespace Club.WindowsShared.Tests;

public sealed class CommandAcceptanceTests : IDisposable
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private readonly TestAuthority _authority = new();
    private readonly Listener _listener = new();

    public void Dispose() => _authority.Dispose();

    [Theory]
    [InlineData("message", HostCommandType.Message, 30)]
    [InlineData("restart", HostCommandType.Restart, 1)]
    [InlineData("shutdown", HostCommandType.Shutdown, 30)]
    public async Task P2_21_C1_C2_a_command_of_the_contract_arrives_with_its_id_and_its_life(
        string wire, HostCommandType type, int life)
    {
        var id = Guid.NewGuid();

        await Connected(async (server, _) =>
        {
            await server.PushAsync("host.command", Json($$"""
                {"commandId":"{{id}}","command":"{{wire}}","message":"Closing at 10 pm.","expiresInSeconds":{{life}}}
                """));
            await Until(() => !_listener.Commands.IsEmpty);

            var command = Assert.Single(_listener.Commands);
            Assert.Equal((id, type, life), (command.CommandId, command.Command, command.ExpiresInSeconds));
            Assert.Equal("Closing at 10 pm.", command.Message);
        });
    }

    [Fact]
    public async Task P2_21_C2_C3_a_command_that_is_not_one_of_the_contract_is_not_handed_on()
    {
        await Connected(async (server, _) =>
        {
            // No life, a command this client does not know, and text where the command goes.
            await server.PushAsync("host.command", Json($$"""{"commandId":"{{Guid.NewGuid()}}","command":"restart"}"""));
            await server.PushAsync("host.command", Json(
                $$"""{"commandId":"{{Guid.NewGuid()}}","command":"run","expiresInSeconds":30}"""));
            await server.PushAsync("host.command", Json(
                $$"""{"commandId":"{{Guid.NewGuid()}}","command":"shutdown /s /t 0","expiresInSeconds":30}"""));
            var last = Guid.NewGuid();
            await server.PushAsync("host.command", Json(
                $$"""{"commandId":"{{last}}","command":"message","message":"after","expiresInSeconds":30}"""));
            await Until(() => !_listener.Commands.IsEmpty);

            // The connection goes on, and only the good one came through.
            Assert.Equal(last, Assert.Single(_listener.Commands).CommandId);
        });
    }

    [Theory]
    [InlineData(CommandOutcome.Done, "done")]
    [InlineData(CommandOutcome.Duplicate, "duplicate")]
    [InlineData(CommandOutcome.Expired, "expired")]
    [InlineData(CommandOutcome.Failed, "failed")]
    public async Task P2_21_C2_the_result_is_reported_as_the_contract_writes_it(CommandOutcome outcome, string wire)
    {
        var id = Guid.NewGuid();

        await Connected(async (server, connection) =>
        {
            await connection.SendCommandResultAsync(id, outcome);
            await Until(() => Results(server).Any());

            var result = Assert.Single(Results(server));
            Assert.Equal(
                ["commandId", "outcome", "type"],
                result.EnumerateObject().Select(property => property.Name).Order(StringComparer.Ordinal));
            Assert.Equal(id, result.GetProperty("commandId").GetGuid());
            Assert.Equal(wire, result.GetProperty("outcome").GetString());
        });
    }

    [Fact]
    public async Task P2_21_C2_a_result_that_found_no_socket_is_not_sent_later()
    {
        await using var server = new FakeClubServer(_authority);
        var connection = Connection(server);
        await connection.SendCommandResultAsync(Guid.NewGuid(), CommandOutcome.Done);

        await Run(connection, async () =>
        {
            await Until(() => Heartbeats(server) >= 3);
            Assert.Empty(Results(server));
        });
    }

    private static JsonElement Json(string text) => JsonDocument.Parse(text).RootElement.Clone();

    private static IEnumerable<JsonElement> Results(FakeClubServer server) => server.Messages
        .Select(message => message.Message)
        .Where(message => message.GetProperty("type").GetString() == "command_result");

    private static int Heartbeats(FakeClubServer server) =>
        server.Messages.Count(message => message.Message.GetProperty("type").GetString() == "heartbeat");

    private async Task Connected(Func<FakeClubServer, DeviceConnection, Task> test)
    {
        await using var server = new FakeClubServer(_authority);
        var connection = Connection(server);
        await Run(connection, async () =>
        {
            // The seat comes last after authentication, so the fake has nothing more of its own to send.
            await Until(() => _listener.Seated && Heartbeats(server) >= 1);
            await test(server, connection);
        });
    }

    private DeviceConnection Connection(FakeClubServer server) => new(
        new ServerFinder(
            SetupCode.Parse($"CLUB1:club.test:{server.Port}:{FakeClubServer.Key}"),
            null,
            new Nobody(),
            (_, _) => Task.FromResult<IPAddress[]>([IPAddress.Loopback]),
            _authority.Trust()),
        new DeviceOptions(_ => "3c:7c:3f:1a:2b:4c", Guid.NewGuid(), "2.0.0", "PC-07"),
        _listener,
        new HostLogBuffer(TimeProvider.System),
        TimeProvider.System,
        (_, token) => Task.Delay(20, token))
    {
        HeartbeatOverride = TimeSpan.FromMilliseconds(50),
    };

    private static async Task Until(Func<bool> done)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        while (!done())
        {
            Assert.True(clock.Elapsed < TimeSpan.FromSeconds(20), "Timed out.");
            await Task.Delay(10, Token);
        }
    }

    private static async Task Run(DeviceConnection connection, Func<Task> test)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(Token);
        var running = connection.RunAsync(stop.Token);
        try
        {
            await test();
        }
        finally
        {
            await stop.CancelAsync();
            await running;
            connection.Dispose();
        }
    }

    private sealed class Listener : IHostListener
    {
        public ConcurrentQueue<HostCommandData> Commands { get; } = new();

        public volatile bool Seated;

        public void Connected() { }

        public void Contact() { }

        public void Configured(HostConfigData config) { }

        public void SeatChanged(HostSeatStateData state) => Seated = true;

        public void CommandReceived(HostCommandData command) => Commands.Enqueue(command);

        public void Disconnected() { }

        public void Refused(DeviceRefusal reason) { }

        public void Warning(string message) { }
    }

    private sealed class Nobody : IDiscovery
    {
        public Task<IReadOnlyList<IPEndPoint>> AskAsync(CancellationToken cancellationToken) =>
            Task.FromResult<IReadOnlyList<IPEndPoint>>([]);
    }
}
