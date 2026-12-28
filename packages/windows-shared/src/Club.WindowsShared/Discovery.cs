using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;
using Club.Contracts;

namespace Club.WindowsShared;

/// <summary>Asks the local network for the server. An answer is only a hint of an address.</summary>
public interface IDiscovery
{
    Task<IReadOnlyList<IPEndPoint>> AskAsync(CancellationToken cancellationToken);
}

/// <summary>One UDP question per network adapter, to the broadcast address (ADR 0023).</summary>
public sealed class UdpDiscovery : IDiscovery
{
    /// <summary>More answers than this are not looked at.</summary>
    public const int MaxAnswers = 32;

    /// <summary>So that one machine cannot fill the list with ports of its own.</summary>
    public const int MaxAnswersPerAddress = 2;

    private readonly Func<IReadOnlyList<(IPAddress From, IPEndPoint To)>> _targets;
    private readonly TimeSpan _wait;

    public UdpDiscovery()
        : this(BroadcastTargets, TimeSpan.FromSeconds(1))
    {
    }

    internal UdpDiscovery(Func<IReadOnlyList<(IPAddress From, IPEndPoint To)>> targets, TimeSpan wait)
    {
        _targets = targets;
        _wait = wait;
    }

    public async Task<IReadOnlyList<IPEndPoint>> AskAsync(CancellationToken cancellationToken)
    {
        var nonce = SetupCode.NewNonce();
        var question = JsonSerializer.SerializeToUtf8Bytes(
            new DiscoveryQuestion { Club = "discover", V = 1, Nonce = nonce }, ContractJson.Options);
        var answers = await Task
            .WhenAll(_targets().Select(target => AskFrom(target.From, target.To, question, nonce, cancellationToken)))
            .ConfigureAwait(false);
        cancellationToken.ThrowIfCancellationRequested();
        return
        [
            .. answers.SelectMany(found => found).Distinct()
                .GroupBy(server => server.Address)
                .SelectMany(same => same.Take(MaxAnswersPerAddress))
                .Take(MaxAnswers),
        ];
    }

    private async Task<List<IPEndPoint>> AskFrom(
        IPAddress from, IPEndPoint to, byte[] question, string nonce, CancellationToken cancellationToken)
    {
        var found = new List<IPEndPoint>();
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(_wait);
        try
        {
            using var socket = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp)
            {
                EnableBroadcast = true,
            };
            socket.Bind(new IPEndPoint(from, 0));
            await socket.SendToAsync(question, SocketFlags.None, to, limit.Token).ConfigureAwait(false);
            // One byte more than allowed, to tell a long datagram from one that just fits.
            var buffer = new byte[DeviceProtocol.MaxDiscoveryBytes + 1];
            // A bound on the datagrams read, so that a flood cannot grow anything.
            for (var read = 0; read < 256 && found.Count < MaxAnswers; read++)
            {
                try
                {
                    var result = await socket
                        .ReceiveFromAsync(buffer, SocketFlags.None, new IPEndPoint(IPAddress.Any, 0), limit.Token)
                        .ConfigureAwait(false);
                    if (result.ReceivedBytes <= DeviceProtocol.MaxDiscoveryBytes
                        && PortFrom(buffer.AsSpan(0, result.ReceivedBytes), nonce) is { } port)
                    {
                        var endpoint = new IPEndPoint(((IPEndPoint)result.RemoteEndPoint).Address, port);
                        if (!found.Contains(endpoint)
                            && found.Count(known => known.Address.Equals(endpoint.Address)) < MaxAnswersPerAddress)
                        {
                            found.Add(endpoint);
                        }
                    }
                }
                // Windows reports a longer datagram, and a refused port, as errors of the receive.
                catch (SocketException error) when (error.SocketErrorCode is SocketError.MessageSize or SocketError.ConnectionReset)
                {
                }
            }
        }
        catch (Exception error) when (error is SocketException or OperationCanceledException)
        {
            // An adapter that cannot send, or the end of the wait.
        }
        return found;
    }

    private static int? PortFrom(ReadOnlySpan<byte> datagram, string nonce)
    {
        try
        {
            var answer = JsonSerializer.Deserialize<DiscoveryAnswer>(datagram, ContractJson.Options);
            return answer is { Club: "server", V: 1, Port: >= 1 and <= 65535 } && answer.Nonce == nonce
                ? answer.Port
                : null;
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        {
            return null;
        }
    }

    private static List<(IPAddress, IPEndPoint)> BroadcastTargets()
    {
        var to = new IPEndPoint(IPAddress.Broadcast, DeviceProtocol.DiscoveryPort);
        return
        [
            .. NetworkInterface.GetAllNetworkInterfaces()
                .Where(adapter => adapter.OperationalStatus == OperationalStatus.Up
                    && adapter.NetworkInterfaceType != NetworkInterfaceType.Loopback)
                .SelectMany(adapter => adapter.GetIPProperties().UnicastAddresses)
                .Where(unicast => unicast.Address.AddressFamily == AddressFamily.InterNetwork)
                .Select(unicast => (unicast.Address, to)),
        ];
    }
}
