using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Club.Contracts;
using Xunit;

namespace Club.WindowsShared.Tests;

public sealed class DeviceConnectionTests : IDisposable
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static readonly Guid Boot = Guid.NewGuid();

    private readonly TestAuthority _authority = new();
    private readonly HostLogBuffer _log = new(TimeProvider.System);
    private readonly Listener _listener = new();
    private readonly ConcurrentQueue<TimeSpan> _waits = new();

    public void Dispose() => _authority.Dispose();

    private sealed class Listener : IHostListener
    {
        public ConcurrentQueue<string> Events { get; } = new();

        public void Connected() => Events.Enqueue("connected");

        public void Contact() => Events.Enqueue("contact");

        public void Configured(HostConfigData config) => Events.Enqueue($"config {config.StationName}");

        public void SeatChanged(HostSeatStateData state) => Events.Enqueue($"seat {state.Session?.DisplayName}");

        public void CommandReceived(HostCommandData command) => Events.Enqueue("command");

        public void Disconnected() => Events.Enqueue("disconnected");

        public void Refused(DeviceRefusal reason) => Events.Enqueue($"refused {reason}");

        public void Warning(string message) => Events.Enqueue($"warning {message}");
    }

    private sealed class Nobody : IDiscovery
    {
        public Task<IReadOnlyList<IPEndPoint>> AskAsync(CancellationToken cancellationToken) =>
            Task.FromResult<IReadOnlyList<IPEndPoint>>([]);
    }

    private DeviceConnection Connection(
        FakeClubServer server, Func<IPAddress, string?>? mac = null, Guid? bootId = null)
    {
        // The fake does not listen on 443, so the code names its port.
        var finder = new ServerFinder(
            SetupCode.Parse($"CLUB1:club.test:{server.Port}:{FakeClubServer.Key}"),
            null,
            new Nobody(),
            (_, _) => Task.FromResult<IPAddress[]>([IPAddress.Loopback]),
            _authority.Trust());
        return new DeviceConnection(
            finder,
            new DeviceOptions(mac ?? (_ => "3c:7c:3f:1a:2b:4c"), bootId ?? Boot, "2.0.0", "PC-07"),
            _listener,
            _log,
            TimeProvider.System,
            async (wait, token) =>
            {
                _waits.Enqueue(wait);
                await Task.Delay(20, token);
            })
        {
            HeartbeatOverride = TimeSpan.FromMilliseconds(50),
        };
    }

    private static async Task Until(Func<bool> done)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        while (!done())
        {
            Assert.True(clock.Elapsed < TimeSpan.FromSeconds(20), "Timed out.");
            await Task.Delay(10, Token);
        }
    }

    private async Task Run(DeviceConnection connection, Func<Task> test)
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

    private static IEnumerable<JsonElement> Sent(FakeClubServer server, string type) => server.Messages
        .Select(message => message.Message)
        .Where(message => message.GetProperty("type").GetString() == type);

    private static SeatSession Juan => new()
    {
        SessionId = Guid.NewGuid(),
        CustomerKind = CustomerKind.Member,
        DisplayName = "Juan",
        StartedAt = DateTimeOffset.UtcNow,
    };

    [Fact]
    public async Task The_result_of_a_command_goes_out_on_the_socket_and_is_dropped_without_one()
    {
        await using var server = new FakeClubServer(_authority) { Session = Juan };
        var connection = Connection(server);
        var id = Guid.NewGuid();

        // Not connected yet: nothing is thrown and nothing is kept.
        await connection.SendCommandResultAsync(Guid.NewGuid(), CommandOutcome.Done);

        await Run(connection, async () =>
        {
            await Until(() => Sent(server, "heartbeat").Any());
            await connection.SendCommandResultAsync(id, CommandOutcome.Expired);
            await Until(() => Sent(server, "command_result").Any());

            var result = Assert.Single(Sent(server, "command_result"));
            Assert.Equal(id, result.GetProperty("commandId").GetGuid());
            Assert.Equal("expired", result.GetProperty("outcome").GetString());
        });
    }

    [Fact]
    public async Task It_says_hello_gets_a_token_and_holds_the_socket_on_one_checked_connection()
    {
        await using var server = new FakeClubServer(_authority) { Session = Juan };

        await Run(Connection(server), async () =>
        {
            await Until(() => Sent(server, "heartbeat").Count() >= 3);

            Assert.Equal(
                ["/api/v1/devices/proof", "/api/v1/devices/hello", "/api/v1/devices/token", "/ws/v1/host"],
                server.Paths);
            Assert.Single(server.Requests.Select(request => request.Connection).Distinct());
            var hello = server.Requests.ElementAt(1).Body;
            Assert.Contains("\"macAddress\":\"3c:7c:3f:1a:2b:4c\"", hello, StringComparison.Ordinal);
            var authenticate = Sent(server, "authenticate").First();
            Assert.Equal("device.token.1", authenticate.GetProperty("accessToken").GetString());
            Assert.Equal(Boot, authenticate.GetProperty("bootId").GetGuid());
            Assert.Equal(Boot, Sent(server, "heartbeat").First().GetProperty("bootId").GetGuid());
            Assert.Equal(
                ["connected", "contact", "contact", "config PC-07", "contact", "contact", "seat Juan"],
                _listener.Events.Take(7));
        });

        Assert.Equal("disconnected", _listener.Events.Last());
    }

    [Fact]
    public async Task Buffered_warnings_are_sent_once()
    {
        await using var server = new FakeClubServer(_authority);
        _log.Add(HostLogLevel.Warning, "The pipe name was taken.");

        await Run(Connection(server), async () =>
        {
            await Until(() => Sent(server, "heartbeat").Count() >= 3);

            var log = Assert.Single(Sent(server, "log"));
            Assert.Equal("The pipe name was taken.", log.GetProperty("entries")[0].GetProperty("message").GetString());
        });
    }

    [Fact]
    public async Task After_a_lost_socket_it_searches_and_checks_again()
    {
        await using var server = new FakeClubServer(_authority);

        await Run(Connection(server), async () =>
        {
            await Until(() => Sent(server, "heartbeat").Any());
            await server.DropSocketAsync();
            await Until(() => server.Paths.Count(path => path == "/ws/v1/host") >= 2);

            Assert.Equal(2, server.Paths.Count(path => path == "/api/v1/devices/proof"));
            Assert.Contains("disconnected", _listener.Events);
            Assert.NotEmpty(_waits);
        });
    }

    [Fact]
    public async Task Every_connection_and_token_of_one_run_has_the_same_boot_id()
    {
        await using var server = new FakeClubServer(_authority);

        await Run(Connection(server, bootId: BootId.Current), async () =>
        {
            await Until(() => Sent(server, "heartbeat").Any());
            await server.DropSocketAsync();
            await Until(() => Sent(server, "authenticate").Count() >= 2);
            var before = Sent(server, "heartbeat").Count();
            await Until(() => Sent(server, "heartbeat").Count() > before + 1);

            var tokens = server.Requests
                .Where(request => request.Path == "/api/v1/devices/token")
                .Select(request => JsonDocument.Parse(request.Body).RootElement.GetProperty("bootId").GetGuid())
                .ToList();
            Assert.True(tokens.Count >= 2);
            var all = tokens.Concat(Sent(server, "authenticate").Concat(Sent(server, "heartbeat"))
                .Select(message => message.GetProperty("bootId").GetGuid()));
            Assert.All(all, id => Assert.Equal(BootId.Current, id));
        });
    }

    [Fact]
    public async Task The_adapter_is_chosen_again_at_every_connection()
    {
        await using var server = new FakeClubServer(_authority);
        var choices = 0;

        await Run(Connection(server, _ => Interlocked.Increment(ref choices) == 1 ? "02:00:00:00:00:01" : "02:00:00:00:00:02"), async () =>
        {
            await Until(() => Sent(server, "heartbeat").Any());
            await server.DropSocketAsync();
            await Until(() => server.Paths.Count(path => path == "/ws/v1/host") >= 2);

            var hellos = server.Requests.Where(request => request.Path.EndsWith("hello", StringComparison.Ordinal)).ToList();
            Assert.Contains("02:00:00:00:00:01", hellos[0].Body, StringComparison.Ordinal);
            Assert.Contains("02:00:00:00:00:02", hellos[1].Body, StringComparison.Ordinal);
            Assert.DoesNotContain("02:00:00:00:00:01", hellos[1].Body, StringComparison.Ordinal);
        });
    }

    [Fact]
    public async Task Without_a_usable_adapter_the_key_is_not_sent()
    {
        await using var server = new FakeClubServer(_authority);

        await Run(Connection(server, _ => null), async () =>
        {
            await Until(() => _listener.Events.Any(e => e.Contains("MAC", StringComparison.Ordinal)));
            Assert.All(server.Paths, path => Assert.Equal("/api/v1/devices/proof", path));
        });
    }

    [Fact]
    public async Task The_token_is_renewed_on_a_new_checked_connection_and_sent_on_the_socket()
    {
        await using var server = new FakeClubServer(_authority) { ExpiresInSeconds = 1 };

        await Run(Connection(server), async () =>
        {
            await Until(() => Sent(server, "authenticate").Count() >= 2);

            Assert.Equal("device.token.2", Sent(server, "authenticate").ElementAt(1).GetProperty("accessToken").GetString());
            var requests = server.Requests.ToList();
            var renewal = requests.Last(request => request.Path.EndsWith("token", StringComparison.Ordinal));
            var proof = requests.First(request => request.Connection == renewal.Connection);
            Assert.StartsWith("/api/v1/devices/proof", proof.Path, StringComparison.Ordinal);
            Assert.NotEqual(requests[0].Connection, renewal.Connection);
        });
    }

    [Fact]
    public async Task A_device_call_carries_the_token_on_a_checked_connection()
    {
        await using var server = new FakeClubServer(_authority);
        using var connection = Connection(server);
        await Assert.ThrowsAsync<HttpRequestException>(
            () => connection.CallAsync<object?>(HttpMethod.Post, "client/logout", null, Token));

        await Run(connection, async () =>
        {
            await Until(() => Sent(server, "heartbeat").Any());
            await connection.CallAsync<object?>(
                HttpMethod.Post, "client/logout", new ClientLogoutRequest { SessionId = Guid.NewGuid() }, Token);

            var logout = server.Requests.Single(request => request.Path == "/api/v1/client/logout");
            Assert.Equal("Bearer device.token.1", logout.Authorization);
            Assert.StartsWith(
                "/api/v1/devices/proof",
                server.Requests.First(request => request.Connection == logout.Connection).Path,
                StringComparison.Ordinal);
        });
    }

    [Fact]
    public async Task Heartbeats_go_on_while_a_new_token_is_slow()
    {
        await using var server = new FakeClubServer(_authority) { ExpiresInSeconds = 1 };
        using var release = new ManualResetEventSlim();
        var asked = 0;
        server.Override = request =>
        {
            if (request.Path.EndsWith("token", StringComparison.Ordinal) && Interlocked.Increment(ref asked) == 2)
            {
                release.Wait(TimeSpan.FromSeconds(4), Token);
            }
            return null;
        };

        await Run(Connection(server), async () =>
        {
            await Until(() => Volatile.Read(ref asked) >= 2);
            var before = Sent(server, "heartbeat").Count();

            await Until(() => Sent(server, "heartbeat").Count() >= before + 10);

            Assert.Single(Sent(server, "authenticate"));
            release.Set();
            await Until(() => Sent(server, "authenticate").Count() >= 2);
        });
    }

    [Fact]
    public async Task A_refused_renewal_says_which_code()
    {
        await using var server = new FakeClubServer(_authority) { ExpiresInSeconds = 1 };
        var asked = 0;
        server.Override = request => request.Path.EndsWith("token", StringComparison.Ordinal) && Interlocked.Increment(ref asked) > 1
            ? FakeClubServer.Problem(403, "device_blocked")
            : null;

        await Run(Connection(server), () => Until(
            () => _listener.Events.Contains("warning The token could not be renewed (device_blocked).")));
    }

    [Fact]
    public async Task A_call_that_waited_is_not_sent_for_a_socket_that_is_gone()
    {
        await using var server = new FakeClubServer(_authority);
        using var release = new ManualResetEventSlim();
        server.Override = request =>
        {
            if (request.Path.EndsWith("logout", StringComparison.Ordinal))
            {
                release.Wait(TimeSpan.FromSeconds(4), Token);
            }
            return null;
        };
        using var connection = Connection(server);
        Task Call() => connection.CallAsync<object?>(
            HttpMethod.Post, "client/logout", new ClientLogoutRequest { SessionId = Guid.NewGuid() }, Token);

        await Run(connection, async () =>
        {
            await Until(() => Sent(server, "heartbeat").Any());
            var first = Call();
            await Until(() => server.Paths.Contains("/api/v1/client/logout"));
            var second = Call();
            server.RefuseSocket = (4410, "device_blocked");
            await server.DropSocketAsync();
            await Task.Delay(500, Token);
            release.Set();

            await first;
            await Assert.ThrowsAsync<HttpRequestException>(() => second);
            Assert.Single(server.Paths, "/api/v1/client/logout");
        });
    }

    [Theory]
    [InlineData("device_blocked", DeviceRefusal.Blocked)]
    [InlineData("device_removed", DeviceRefusal.Removed)]
    [InlineData("device_other_branch", DeviceRefusal.OtherBranch)]
    [InlineData("client_too_old", DeviceRefusal.ClientTooOld)]
    public async Task A_refused_PC_is_told_so_and_asks_again_later(string code, DeviceRefusal reason)
    {
        await using var server = new FakeClubServer(_authority);
        server.Override = request => request.Path.EndsWith("hello", StringComparison.Ordinal)
            ? FakeClubServer.Problem(403, code)
            : null;

        await Run(Connection(server), async () =>
        {
            await Until(() => _listener.Events.Count(e => e == $"refused {reason}") >= 2);

            Assert.DoesNotContain("/api/v1/devices/token", server.Paths);
        });
    }

    [Theory]
    [InlineData(4410, "device_blocked", "refused Blocked")]
    [InlineData(4410, "device_removed", "refused Removed")]
    [InlineData(4426, "client_too_old", "refused ClientTooOld")]
    public async Task A_refusal_on_the_socket_is_told_too(int close, string code, string expected)
    {
        await using var server = new FakeClubServer(_authority) { RefuseSocket = (close, code) };

        await Run(Connection(server), () => Until(() => _listener.Events.Contains(expected)));

        Assert.DoesNotContain("connected", _listener.Events);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task After_a_fast_reboot_duplicate_device_is_retried_until_it_passes(bool onTheSocket)
    {
        await using var server = new FakeClubServer(_authority);
        var refusals = 0;
        if (onTheSocket)
        {
            server.RefuseSocket = (4409, "duplicate_device");
        }
        else
        {
            server.Override = request => request.Path.EndsWith("token", StringComparison.Ordinal) && ++refusals <= 6
                ? FakeClubServer.Problem(409, "duplicate_device")
                : null;
        }

        await Run(Connection(server), async () =>
        {
            await Until(() => _waits.Count >= 6);
            server.RefuseSocket = null;
            await Until(() => _listener.Events.Contains("connected"));

            // Short waits: the server lets go of the old socket after about 30 s.
            Assert.All(_waits, wait => Assert.True(wait <= TimeSpan.FromSeconds(10)));
            Assert.DoesNotContain(_listener.Events, e => e.StartsWith("refused", StringComparison.Ordinal));
        });
    }

    [Fact]
    public async Task No_token_or_key_reaches_a_warning_and_a_new_run_starts_from_nothing()
    {
        await using var server = new FakeClubServer(_authority);
        server.Override = request => request.Path.EndsWith("hello", StringComparison.Ordinal)
            ? FakeClubServer.Problem(429, "rate_limited")
            : null;

        await Run(Connection(server), () => Until(() => _waits.Count >= 3));

        Assert.All(_listener.Events, e =>
        {
            Assert.DoesNotContain(FakeClubServer.Key, e, StringComparison.Ordinal);
            Assert.DoesNotContain("device.token", e, StringComparison.Ordinal);
        });
    }
}
