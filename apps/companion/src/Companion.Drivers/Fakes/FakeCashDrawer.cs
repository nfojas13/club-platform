namespace Companion.Drivers.Fakes;

public sealed class FakeCashDrawer : FakeDevice, ICashDrawer
{
    private int _timesOpened;

    public int TimesOpened => Volatile.Read(ref _timesOpened);

    public Task<DeviceResult> OpenAsync(CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var result = Fault ?? DeviceResult.Ok;
        if (result == DeviceResult.Ok)
        {
            Interlocked.Increment(ref _timesOpened);
        }
        return Task.FromResult(result);
    }
}
