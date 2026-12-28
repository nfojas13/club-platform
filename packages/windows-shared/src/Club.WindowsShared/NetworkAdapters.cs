using System.Net;
using System.Net.NetworkInformation;

namespace Club.WindowsShared;

/// <param name="Addresses">The adapter's IP addresses.</param>
/// <param name="Mac">Its hardware address.</param>
public sealed record NetworkAdapter(IReadOnlyList<IPAddress> Addresses, PhysicalAddress Mac);

/// <summary>Finds the MAC address that identifies this PC (ADR 0023).</summary>
public static class NetworkAdapters
{
    public static IReadOnlyList<NetworkAdapter> OfThisComputer() =>
    [
        .. NetworkInterface.GetAllNetworkInterfaces()
            .Where(adapter => adapter.OperationalStatus == OperationalStatus.Up)
            .Select(adapter => new NetworkAdapter(
                [.. adapter.GetIPProperties().UnicastAddresses.Select(unicast => unicast.Address)],
                adapter.GetPhysicalAddress())),
    ];

    /// <returns>
    /// The address of the adapter that has <paramref name="local"/>, the local end of the connection to
    /// the server, written aa:bb:cc:dd:ee:ff. Null if no adapter has it or its address is not one a
    /// server accepts (none, all zero, broadcast or multicast).
    /// </returns>
    public static string? MacFor(IPAddress local, IReadOnlyList<NetworkAdapter> adapters)
    {
        ArgumentNullException.ThrowIfNull(local);
        ArgumentNullException.ThrowIfNull(adapters);
        var wanted = Plain(local);
        var bytes = adapters
            .FirstOrDefault(adapter => adapter.Addresses.Any(address => Plain(address).Equals(wanted)))
            ?.Mac.GetAddressBytes();
        // The lowest bit of the first byte marks multicast, and with it broadcast.
        if (bytes is not { Length: 6 } || (bytes[0] & 1) != 0 || bytes.All(part => part == 0))
        {
            return null;
        }
        return string.Join(':', bytes.Select(part => part.ToString("x2", System.Globalization.CultureInfo.InvariantCulture)));
    }

    // The same address can be written with a scope or as IPv4 inside IPv6.
    private static IPAddress Plain(IPAddress address) => address.IsIPv4MappedToIPv6
        ? address.MapToIPv4()
        : new IPAddress(address.GetAddressBytes());
}
