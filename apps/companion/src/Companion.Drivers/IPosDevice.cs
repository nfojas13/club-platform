namespace Companion.Drivers;

/// <summary>Whether a device can be used now.</summary>
public enum DeviceState
{
    /// <summary>The zero value, so that a state nobody set is never "ready".</summary>
    NotConnected,
    Ready,

    /// <summary>Connected but not usable, for example out of paper or with its cover open.</summary>
    NeedsAttention,
}

/// <summary>What happened to a print, drawer or scan request.</summary>
public enum DeviceResult
{
    /// <summary>
    /// It was sent and no answer came: it may or may not have happened, so do not repeat it blindly.
    /// The zero value, so that a result nobody set is never a success.
    /// </summary>
    Unknown,
    Ok,

    /// <summary>Nothing was sent to the device.</summary>
    NotConnected,

    /// <summary>The device refused or could not do it.</summary>
    Failed,
}

/// <summary>
/// What every POS device can tell. An implementation must be thread-safe and must serialise its own
/// input and output, so that two requests never mix on the wire.
/// </summary>
public interface IPosDevice
{
    /// <summary>True for a stand-in with no hardware behind it.</summary>
    bool IsSimulated { get; }

    /// <summary>
    /// Returns promptly and never blocks the calling thread, also while a request is in progress or the
    /// device is unplugged.
    /// </summary>
    Task<DeviceState> GetStateAsync(CancellationToken cancellationToken = default);
}
