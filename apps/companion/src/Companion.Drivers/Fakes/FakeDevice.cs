namespace Companion.Drivers.Fakes;

/// <summary>A device with no hardware. Set <see cref="Fault"/> to make it fail.</summary>
public abstract class FakeDevice : IPosDevice
{
    private readonly Lock _faultLock = new();
    private DeviceResult? _fault;

    /// <summary>
    /// Null when working. <see cref="DeviceResult.NotConnected"/> unplugs it;
    /// <see cref="DeviceResult.Failed"/> and <see cref="DeviceResult.Unknown"/> make requests end so.
    /// </summary>
    public DeviceResult? Fault
    {
        get
        {
            lock (_faultLock)
            {
                return _fault;
            }
        }
        set
        {
            lock (_faultLock)
            {
                _fault = value;
            }
            if (value == DeviceResult.NotConnected)
            {
                OnUnplugged();
            }
        }
    }

    public bool IsSimulated => true;

    public Task<DeviceState> GetStateAsync(CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return Task.FromResult(Fault switch
        {
            null or DeviceResult.Ok => DeviceState.Ready,
            DeviceResult.NotConnected => DeviceState.NotConnected,
            _ => DeviceState.NeedsAttention,
        });
    }

    private protected virtual void OnUnplugged()
    {
    }
}
