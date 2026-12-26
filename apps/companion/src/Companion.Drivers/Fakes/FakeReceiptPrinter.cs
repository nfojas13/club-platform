namespace Companion.Drivers.Fakes;

public sealed class FakeReceiptPrinter : FakeDevice, IReceiptPrinter
{
    private readonly Lock _lock = new();
    private readonly List<Receipt> _printed = [];

    /// <summary>A copy of what was printed so far.</summary>
    public IReadOnlyList<Receipt> Printed
    {
        get
        {
            lock (_lock)
            {
                return [.. _printed];
            }
        }
    }

    public Task<DeviceResult> PrintAsync(Receipt receipt, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(receipt);
        cancellationToken.ThrowIfCancellationRequested();
        var result = Fault ?? DeviceResult.Ok;
        if (result == DeviceResult.Ok)
        {
            lock (_lock)
            {
                _printed.Add(receipt);
            }
        }
        return Task.FromResult(result);
    }
}
