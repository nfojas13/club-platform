namespace Companion.Drivers;

public interface ICashDrawer : IPosDevice
{
    Task<DeviceResult> OpenAsync(CancellationToken cancellationToken = default);
}
