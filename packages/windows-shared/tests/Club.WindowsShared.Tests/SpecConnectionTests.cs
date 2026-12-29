using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Club.Contracts;
using Xunit;

namespace Club.WindowsShared.Tests;

/// <summary>P2-16: identity, tokens, reconnecting and warnings, against a server written from the contract.</summary>
public sealed class SpecConnectionTests
{
    private const string Mac = "3c:7c:3f:1a:2b:4c";
    private static readonly Guid Boot = Guid.Parse("0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4b01");

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private sealed class Listener : IHostListener
    {
        public int Connects;
        public int Disconnects;
        public ConcurrentQueue<DeviceRefusal> Refusals { get; } = new();
        public ConcurrentQueue<string> Warnings { get; } = new();
        public ConcurrentQueue<HostSeatStateData> Seats { get; } = new();

        public void Connected() => Interlocked.Increment(ref Connects);
        public void Contact() { }
        public void Configured(HostConfigData config) { }
        public void SeatChanged(HostSeatStateData state) => Seats.Enqueue(state);
        public void CommandReceived(HostCommandData command) { }
        public void Disconnected() => Interlocked.Increment(ref Disconnects);
        public void Refused(DeviceRefusal reason) => Refusals.Enqueue(reason);
        public void Warning(string message) => Warnings.Enqueue(message);
    }

    private sealed class Pc : IAsyncDisposable
    {
        private readonly CancellationTokenSource _stop = new();
        private Task _run = Task.CompletedTask;

        public Listener Heard { get; } = new();
        public HostLogBuffer Log { get; } = new(TimeProvider.System);
        public ConcurrentQueue<TimeSpan> Waits { get; } = new();
        public ConcurrentQueue<IPAddress> AskedFor { get; } = new();
        public Func<string?> MacNow { get; set; } = () => Mac;
        public DeviceConnection Connection { get; private set; } = null!;

        public Pc Start(SpecAuthority authority, Func<IPEndPoint> server, string? computerName = "PC-07")
        {
            var finder = new ServerFinder(
                SetupCode.Parse(SpecServer.CodeText(1)),
                null,
                new SpecNetwork(() => [server()]),
                (_, _) => Task.FromResult<IPAddress[]>([]),
                authority.Trust());
            var options = new DeviceOptions(
                local =>
                {
                    AskedFor.Enqueue(local);
                    return MacNow();
                },
                Boot,
                "2.0.0",
                computerName);
            Connection = new DeviceConnection(finder, options, Heard, Log, TimeProvider.System, async (wait, cancel) =>
            {
                Waits.Enqueue(wait);
                await Task.Delay(20, cancel);
            })
            {
                HeartbeatOverride = TimeSpan.FromMilliseconds(100),
            };
            _run = Task.Run(() => Connection.RunAsync(_stop.Token));
            return this;
        }

        public async ValueTask DisposeAsync()
        {
            await _stop.CancelAsync();
            try
            {
                await _run;
            }
            catch (OperationCanceledException)
            {
            }
            Connection?.Dispose();
            _stop.Dispose();
        }
    }

    private static async Task Until(Func<bool> done, string what, Pc? pc = null)
    {
        for (var i = 0; i < 750; i++)
        {
            if (done())
            {
                return;
            }
            await Task.Delay(20, Token);
        }
        Assert.Fail($"Never happened: {what}. Warnings: {string.Join(" | ", pc?.Heard.Warnings.TakeLast(5) ?? [])}");
    }

    private static string Field(SpecRequest request, string name)
    {
        using var body = JsonDocument.Parse(request.Body);
        return body.RootElement.GetProperty(name).GetString()!;
    }

    private static IEnumerable<SpecRequest> To(SpecServer server, string path) =>
        server.Requests.Where(request => request.Path == path);

    /// <summary>On each TCP connection the proof comes first, and it carries no secret.</summary>
    private static void AssertProofFirstOnEveryConnection(SpecServer server)
    {
        foreach (var connection in server.Requests.GroupBy(request => request.Connection))
        {
            var first = connection.First();
            Assert.Equal("/api/v1/devices/proof", first.Path);
            Assert.DoesNotContain(SpecServer.Key, first.Everything, StringComparison.Ordinal);
            Assert.DoesNotContain("spec-device-token", first.Everything, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task It_says_hello_gets_a_token_and_opens_the_socket_in_that_order()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        await using var pc = new Pc().Start(authority, () => server.EndPoint);
        await Until(() => server.Messages.Any(m => m.Type == "heartbeat"), "heartbeat", pc);

        var paths = server.Requests.Select(r => r.Path).Where(p => p != "/api/v1/devices/proof").ToList();
        Assert.Equal(["/api/v1/devices/hello", "/api/v1/devices/token", "/ws/v1/host"], paths.Take(3));
        AssertProofFirstOnEveryConnection(server);

        var hello = To(server, "/api/v1/devices/hello").First();
        Assert.Equal(Mac, Field(hello, "macAddress"));
        Assert.Equal(SpecServer.Key, Field(hello, "setupKey"));
        Assert.Equal("2.0.0", Field(hello, "clientVersion"));
        Assert.Equal("PC-07", Field(hello, "computerName"));
        var token = To(server, "/api/v1/devices/token").First();
        Assert.Equal(Mac, Field(token, "macAddress"));
        Assert.Equal(Boot.ToString(), Field(token, "bootId"));

        var authenticate = server.Messages.First();
        Assert.Equal("authenticate", authenticate.Type);
        Assert.Equal("spec-device-token-1", authenticate.Json.GetProperty("accessToken").GetString());
        Assert.Equal(Boot.ToString(), authenticate.Json.GetProperty("bootId").GetString());
        Assert.Equal(
            Boot.ToString(),
            server.Messages.First(m => m.Type == "heartbeat").Json.GetProperty("bootId").GetString());
        Assert.DoesNotContain(server.Requests, r => r.Target.Contains("spec-device-token", StringComparison.Ordinal));
        Assert.All(pc.AskedFor, address => Assert.Equal(IPAddress.Loopback, address));
    }

    [Fact]
    public async Task With_no_allowed_computer_name_the_field_is_left_out_not_sent_as_null()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        await using var pc = new Pc().Start(authority, () => server.EndPoint, computerName: null);
        await Until(() => server.Messages.Any(m => m.Type == "heartbeat"), "heartbeat", pc);

        using var hello = JsonDocument.Parse(To(server, "/api/v1/devices/hello").First().Body);
        Assert.False(hello.RootElement.TryGetProperty("computerName", out _));
        Assert.False(server.Messages.First(m => m.Type == "heartbeat").Json.TryGetProperty("computerName", out _));
    }

    [Fact]
    public async Task The_mac_and_the_proof_are_checked_again_at_every_connection()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        var mac = Mac;
        await using var pc = new Pc { MacNow = () => mac }.Start(authority, () => server.EndPoint);
        await Until(() => server.Messages.Any(m => m.Type == "heartbeat"), "first connection", pc);

        mac = "02:00:00:aa:bb:cc";
        await server.CloseSocketAsync(1001);
        await Until(() => server.Messages.Count(m => m.Type == "authenticate") >= 2, "second connection", pc);

        Assert.Equal(mac, Field(To(server, "/api/v1/devices/token").Last(), "macAddress"));
        Assert.Equal(mac, Field(To(server, "/api/v1/devices/hello").Last(), "macAddress"));
        AssertProofFirstOnEveryConnection(server);
    }

    [Fact]
    public async Task Without_a_usable_mac_nothing_is_registered()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        await using var pc = new Pc { MacNow = () => null }.Start(authority, () => server.EndPoint);
        await Until(() => pc.Waits.Count >= 3, "retries", pc);

        Assert.Empty(To(server, "/api/v1/devices/hello"));
        Assert.Empty(To(server, "/api/v1/devices/token"));
    }

    [Theory]
    [InlineData("bad certificate")]
    [InlineData("no proof")]
    public async Task A_server_that_takes_over_the_address_gets_no_secret(string fault)
    {
        using var authority = new SpecAuthority();
        using var stranger = new SpecAuthority();
        await using var real = new SpecServer(authority.Issue());
        await using var imposter = new SpecServer(fault == "no proof" ? authority.Issue() : stranger.Issue())
        {
            KnownKey = SpecServer.OtherKey,
        };
        var at = real.EndPoint;
        await using var pc = new Pc().Start(authority, () => at);
        await Until(() => real.Messages.Any(m => m.Type == "heartbeat"), "first connection", pc);

        at = imposter.EndPoint;
        await real.DisposeAsync();
        await Until(() => pc.Waits.Count >= 5, "retries", pc);

        Assert.DoesNotContain(imposter.Requests, r =>
            r.Everything.Contains(SpecServer.Key, StringComparison.Ordinal)
            || r.Everything.Contains("spec-device-token", StringComparison.Ordinal));
        Assert.Empty(imposter.Messages);
        await Assert.ThrowsAnyAsync<Exception>(() => pc.Connection.CallAsync<object>(
            HttpMethod.Post, "client/logout", new ClientLogoutRequest { SessionId = Guid.NewGuid() }, Token));
        Assert.DoesNotContain(imposter.Requests, r => r.Path == "/api/v1/client/logout");
    }

    [Theory]
    [InlineData("/api/v1/devices/hello")]
    [InlineData("/api/v1/devices/token")]
    [InlineData("/ws/v1/host")]
    public async Task No_redirect_of_a_request_with_a_secret_is_followed(string path)
    {
        using var authority = new SpecAuthority();
        await using var target = new SpecServer(authority.Issue());
        await using var server = new SpecServer(authority.Issue());
        server.Override = request => request.Path == path
            ? new SpecReply(307, "", $"https://127.0.0.1:{target.EndPoint.Port}{request.Target}")
            : null;
        await using var pc = new Pc().Start(authority, () => server.EndPoint);
        await Until(() => To(server, path).Count() >= 3, "retries", pc);

        Assert.Empty(target.Requests);
        Assert.Empty(target.Messages);
    }

    [Fact]
    public async Task A_call_sends_the_token_only_after_a_proof_and_follows_no_redirect()
    {
        using var authority = new SpecAuthority();
        await using var target = new SpecServer(authority.Issue());
        await using var server = new SpecServer(authority.Issue());
        await using var pc = new Pc().Start(authority, () => server.EndPoint);
        await Until(() => server.Messages.Any(m => m.Type == "heartbeat"), "connection", pc);

        await pc.Connection.CallAsync<object>(
            HttpMethod.Post, "client/logout", new ClientLogoutRequest { SessionId = Guid.NewGuid() }, Token);
        var call = Assert.Single(To(server, "/api/v1/client/logout"));
        Assert.Contains("Bearer spec-device-token-1", call.Headers, StringComparison.Ordinal);
        AssertProofFirstOnEveryConnection(server);

        server.Override = request => request.Path == "/api/v1/client/logout"
            ? new SpecReply(307, "", $"https://127.0.0.1:{target.EndPoint.Port}{request.Target}")
            : null;
        await Assert.ThrowsAnyAsync<Exception>(() => pc.Connection.CallAsync<object>(
            HttpMethod.Post, "client/logout", new ClientLogoutRequest { SessionId = Guid.NewGuid() }, Token));
        Assert.Empty(target.Requests);
    }

    [Fact]
    public async Task A_duplicate_device_answer_after_a_fast_reboot_recovers_by_itself()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        var refusals = 0;
        server.Override = request => request.Path == "/api/v1/devices/token" && Interlocked.Increment(ref refusals) <= 6
            ? SpecReply.Problem(409, "duplicate_device")
            : null;
        await using var pc = new Pc().Start(authority, () => server.EndPoint);
        await Until(() => server.Messages.Any(m => m.Type == "heartbeat"), "recovery", pc);

        Assert.Empty(pc.Heard.Refusals);
        Assert.True(pc.Waits.Count >= 6);
        Assert.True(pc.Waits.Take(6).Distinct().Count() > 1, "the waits must back off");
        Assert.All(pc.Waits, wait => Assert.InRange(wait, TimeSpan.FromMilliseconds(1), TimeSpan.FromMinutes(1)));
    }

    [Fact]
    public async Task Searching_for_a_server_that_is_not_there_backs_off_at_random()
    {
        using var authority = new SpecAuthority();
        var server = new SpecServer(authority.Issue());
        var gone = server.EndPoint;
        await server.DisposeAsync();
        await using var pc = new Pc().Start(authority, () => gone);
        await Until(() => pc.Waits.Count >= 8, "retries", pc);

        var waits = pc.Waits.Take(8).ToList();
        Assert.True(waits[5] > waits[0], "the waits must grow");
        Assert.True(waits.Distinct().Count() > 4, "the waits must be random");
        Assert.All(waits, wait => Assert.InRange(wait, TimeSpan.FromMilliseconds(1), TimeSpan.FromMinutes(1)));
    }

    [Fact]
    public async Task A_socket_closed_as_duplicate_is_opened_again()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        await using var pc = new Pc().Start(authority, () => server.EndPoint);
        await Until(() => server.Messages.Any(m => m.Type == "heartbeat"), "connection", pc);

        await server.CloseSocketAsync(4409);
        await Until(() => server.Messages.Count(m => m.Type == "authenticate") >= 2, "reconnect", pc);

        Assert.Empty(pc.Heard.Refusals);
        Assert.True(pc.Heard.Disconnects >= 1);
    }

    [Theory]
    [InlineData("/api/v1/devices/hello", "device_blocked", DeviceRefusal.Blocked)]
    [InlineData("/api/v1/devices/hello", "device_removed", DeviceRefusal.Removed)]
    [InlineData("/api/v1/devices/hello", "device_other_branch", DeviceRefusal.OtherBranch)]
    [InlineData("/api/v1/devices/hello", "client_too_old", DeviceRefusal.ClientTooOld)]
    [InlineData("/api/v1/devices/token", "device_blocked", DeviceRefusal.Blocked)]
    [InlineData("/api/v1/devices/token", "device_removed", DeviceRefusal.Removed)]
    [InlineData("/api/v1/devices/token", "client_too_old", DeviceRefusal.ClientTooOld)]
    public async Task A_refused_pc_is_told_why_and_comes_back_when_allowed(string path, string code, DeviceRefusal reason)
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        var refuse = true;
        server.Override = request => refuse && request.Path == path ? SpecReply.Problem(403, code) : null;
        await using var pc = new Pc().Start(authority, () => server.EndPoint);
        await Until(() => !pc.Heard.Refusals.IsEmpty, "refusal", pc);
        Assert.Equal(reason, pc.Heard.Refusals.First());

        refuse = false;
        await Until(() => server.Messages.Any(m => m.Type == "heartbeat"), "allowed again", pc);
    }

    [Theory]
    [InlineData(4426, null, DeviceRefusal.ClientTooOld)]
    [InlineData(4410, "device_blocked", DeviceRefusal.Blocked)]
    [InlineData(4410, "device_removed", DeviceRefusal.Removed)]
    public async Task A_refusal_on_the_socket_is_reported(int close, string? code, DeviceRefusal reason)
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        await using var pc = new Pc().Start(authority, () => server.EndPoint);
        await Until(() => server.Messages.Any(m => m.Type == "heartbeat"), "connection", pc);

        if (code is not null)
        {
            await server.SendAsync("connection.error", new { code, message = "refused" });
        }
        await server.CloseSocketAsync(close);
        await Until(() => !pc.Heard.Refusals.IsEmpty, "refusal", pc);
        Assert.Equal(reason, pc.Heard.Refusals.First());
    }

    [Fact]
    public async Task A_new_token_is_sent_on_the_socket_before_the_old_one_runs_out()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue()) { TokenLifetimeSeconds = 4 };
        await using var pc = new Pc().Start(authority, () => server.EndPoint);
        await Until(() => server.Messages.Any(m => m.Type == "authenticate"), "connection", pc);
        var started = System.Diagnostics.Stopwatch.StartNew();
        await Until(() => server.Messages.Count(m => m.Type == "authenticate") >= 2, "renewal", pc);

        Assert.True(started.Elapsed < TimeSpan.FromSeconds(4), $"renewed after {started.Elapsed}");
        var renewals = server.Messages.Where(m => m.Type == "authenticate").Take(2).ToList();
        Assert.Equal(renewals[0].Connection, renewals[1].Connection);
        Assert.NotEqual(
            renewals[0].Json.GetProperty("accessToken").GetString(),
            renewals[1].Json.GetProperty("accessToken").GetString());
    }

    [Fact]
    public async Task Warnings_from_before_the_connection_reach_the_server_within_the_contract_limits()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        var pc = new Pc();
        for (var i = 0; i < 23; i++)
        {
            pc.Log.Add(HostLogLevel.Warning, $"problem {i:00}");
        }
        pc.Log.Add(HostLogLevel.Error, new string('x', 900));
        await using var running = pc.Start(authority, () => server.EndPoint);

        List<JsonElement> Entries() =>
            [.. server.Messages.Where(m => m.Type == "log").SelectMany(m => m.Json.GetProperty("entries").EnumerateArray())];
        await Until(() => Entries().Count >= 24, "log entries", pc);

        Assert.All(server.Messages.Where(m => m.Type == "log"), m =>
            Assert.InRange(m.Json.GetProperty("entries").GetArrayLength(), 1, 10));
        Assert.All(Entries(), entry =>
        {
            Assert.InRange(entry.GetProperty("message").GetString()!.Length, 1, 500);
            Assert.InRange(entry.GetProperty("secondsAgo").GetInt32(), 0, 86400);
        });
        Assert.Contains(Entries(), e => e.GetProperty("message").GetString() == "problem 00");
        Assert.Contains(Entries(), e => e.GetProperty("level").GetString() == "error");
    }

    [Fact]
    public void The_warning_buffer_is_small_and_keeps_no_empty_entry()
    {
        var buffer = new HostLogBuffer(TimeProvider.System);
        buffer.Add(HostLogLevel.Warning, "");
        Assert.Empty(buffer.Take());
        for (var i = 0; i < 1000; i++)
        {
            buffer.Add(HostLogLevel.Warning, $"problem {i}");
        }
        var kept = new List<HostLogEntryInput>();
        for (var batch = buffer.Take(); batch.Count > 0; batch = buffer.Take())
        {
            kept.AddRange(batch);
        }
        Assert.InRange(kept.Count, 1, 50);
        Assert.Contains(kept, entry => entry.Message == "problem 999");
    }

    [Theory]
    [InlineData("CLUB1:club.spec.test:443:" + SpecServer.Key)]
    [InlineData("key " + SpecServer.Key)]
    [InlineData("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlc2lnbmF0dXJl")]
    public void A_secret_that_slips_into_a_warning_is_removed(string text)
    {
        var buffer = new HostLogBuffer(TimeProvider.System);
        buffer.Add(HostLogLevel.Error, $"failed: {text}");
        var message = Assert.Single(buffer.Take()).Message;
        Assert.DoesNotContain(SpecServer.Key, message, StringComparison.Ordinal);
        Assert.DoesNotContain("c2lnbmF0dXJl", message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("/api/v1/devices/proof")]
    [InlineData("/api/v1/devices/hello")]
    [InlineData("/api/v1/devices/token")]
    [InlineData("/ws/v1/host")]
    public async Task No_key_or_token_reaches_a_log_even_if_the_server_repeats_them(string path)
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        server.Override = request => request.Path == path
            ? SpecReply.Problem(500, "internal_error", $"{SpecServer.Key} spec-device-token-1")
            : null;
        await using var pc = new Pc().Start(authority, () => server.EndPoint);
        await Until(() => To(server, path).Count() >= 3, "retries", pc);

        var logged = pc.Heard.Warnings.ToList();
        for (var batch = pc.Log.Take(); batch.Count > 0; batch = pc.Log.Take())
        {
            logged.AddRange(batch.Select(entry => entry.Message));
        }
        Assert.All(logged, line =>
        {
            Assert.DoesNotContain(SpecServer.Key, line, StringComparison.Ordinal);
            Assert.DoesNotContain("spec-device-token", line, StringComparison.Ordinal);
        });
    }

    [Fact]
    public async Task A_new_start_uses_nothing_from_the_run_before()
    {
        using var authority = new SpecAuthority();
        await using var server = new SpecServer(authority.Issue());
        await using (var first = new Pc().Start(authority, () => server.EndPoint))
        {
            await Until(() => server.Messages.Any(m => m.Type == "heartbeat"), "first run", first);
        }
        await using var second = new Pc().Start(authority, () => server.EndPoint);
        await Until(() => server.Messages.Count(m => m.Type == "authenticate") >= 2, "second run", second);

        Assert.Equal(2, To(server, "/api/v1/devices/hello").Count());
        Assert.Equal(2, To(server, "/api/v1/devices/token").Count());
        Assert.Equal(
            "spec-device-token-2",
            server.Messages.Last(m => m.Type == "authenticate").Json.GetProperty("accessToken").GetString());
    }
}
