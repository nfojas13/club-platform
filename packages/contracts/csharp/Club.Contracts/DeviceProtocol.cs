namespace Club.Contracts;

/// <summary>
/// The fixed values of server discovery, the server proof and the host socket. The TypeScript side
/// has the same values in DEVICE_PROTOCOL, HOST_SOCKET_LIMITS and HOST_SOCKET_CLOSE; a test keeps
/// them equal. ADR 0023 and 0027.
/// </summary>
public static class DeviceProtocol
{
    public const int DiscoveryPort = 47810;
    public const int MaxDiscoveryBytes = 200;
    public const string ProofContext = "club-server-proof-v1";

    public const string HostSocketPath = "/ws/v1/host";
    public const int MaxMessageBytes = 32768;

    public const int CloseUnauthenticated = 4401;
    public const int CloseDuplicateDevice = 4409;
    public const int CloseDeviceRefused = 4410;
    public const int CloseClientTooOld = 4426;
}
