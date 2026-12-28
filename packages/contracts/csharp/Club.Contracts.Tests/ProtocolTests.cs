using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Xunit;

namespace Club.Contracts.Tests;

/// <summary>The PC messages of Phase 2, read from the examples that the TypeScript tests validate.</summary>
public class ProtocolTests
{
    private static string Example(string name) => File.ReadAllText(
        Path.Combine(AppContext.BaseDirectory, "examples", "protocol", name + ".json"));

    private static void RoundTrips<T>(string name)
    {
        var json = Example(name);
        var value = JsonSerializer.Deserialize<T>(json, ContractJson.Options);
        var written = JsonSerializer.Serialize(value, ContractJson.Options);
        Assert.True(JsonNode.DeepEquals(JsonNode.Parse(json), JsonNode.Parse(written)), written);
    }

    private static void EventRoundTrips<TData>(string name, string type)
    {
        var envelope = JsonSerializer.Deserialize<EventEnvelope>(Example(name), ContractJson.Options)!;
        Assert.True(envelope.IsKnown);
        Assert.Equal(type, envelope.Type);
        var data = envelope.Data.Deserialize<TData>(ContractJson.Options);
        var written = JsonSerializer.Serialize(data, ContractJson.Options);
        Assert.True(
            JsonNode.DeepEquals(JsonNode.Parse(Example(name))!["data"], JsonNode.Parse(written)), written);
    }

    [Fact]
    public void Discovery_and_device_messages_round_trip()
    {
        RoundTrips<DiscoveryQuestion>("DiscoveryQuestion");
        RoundTrips<DiscoveryAnswer>("DiscoveryAnswer");
        RoundTrips<ServerProof>("ServerProof");
        RoundTrips<DeviceHelloRequest>("DeviceHelloRequest");
        RoundTrips<DeviceTokenRequest>("DeviceTokenRequest");
        RoundTrips<DeviceTokenResponse>("DeviceTokenResponse");
        RoundTrips<ClientSession>("ClientSession");
        RoundTrips<ClientMe>("ClientMe");
    }

    [Fact]
    public void Messages_to_the_host_socket_round_trip()
    {
        RoundTrips<HostAuthenticateRequest>("HostAuthenticateRequest");
        RoundTrips<HostHeartbeatRequest>("HostHeartbeatRequest");
        RoundTrips<HostCommandResultRequest>("HostCommandResultRequest");
        RoundTrips<HostLogRequest>("HostLogRequest");
        RoundTrips<HostRecoveryUsedRequest>("HostRecoveryUsedRequest");
    }

    [Fact]
    public void Events_from_the_host_socket_round_trip()
    {
        EventRoundTrips<HostAuthenticatedData>("HostAuthenticatedEvent", EventTypes.HostAuthenticated);
        EventRoundTrips<HostConfigData>("HostConfigEvent", EventTypes.HostConfig);
        EventRoundTrips<HostSeatStateData>("HostSeatStateEvent", EventTypes.HostSeatState);
        EventRoundTrips<HostCommandData>("HostCommandEvent", EventTypes.HostCommand);
        EventRoundTrips<StationUpdatedData>("StationUpdatedEvent", EventTypes.StationUpdated);
    }

    [Fact]
    public void Server_proof_follows_the_written_rule()
    {
        var vector = JsonNode.Parse(Example("proof-vector"))!;
        var key = Convert.FromBase64String(vector["setupKey"]!.GetValue<string>()
            .Replace('-', '+').Replace('_', '/') + "=");
        var hash = SHA256.HashData(key);
        var keyId = Convert.ToHexStringLower(SHA256.HashData(hash))[..16];
        var message = $"{DeviceProtocol.ProofContext}\n{vector["nonce"]!.GetValue<string>()}\n{keyId}";
        var proof = Convert.ToBase64String(HMACSHA256.HashData(hash, Encoding.UTF8.GetBytes(message)))
            .TrimEnd('=').Replace('+', '-').Replace('/', '_');

        Assert.Equal(vector["keyId"]!.GetValue<string>(), keyId);
        Assert.Equal(vector["proof"]!.GetValue<string>(), proof);
    }
}
