using System.Threading.Channels;

namespace Companion.Drivers.Fakes;

/// <summary>
/// Unlike a real scanner, it keeps scans made while nobody is reading, so that a test can scan first
/// and read afterwards.
/// </summary>
public sealed class FakeBarcodeScanner : FakeDevice, IBarcodeScanner
{
    private readonly Channel<string> _scans = Channel.CreateUnbounded<string>();
    private CancellationTokenSource _unplugged = new();

    /// <summary>Acts as if this code was scanned.</summary>
    public void Scan(string code) => _scans.Writer.TryWrite(code);

    public async Task<ScanResult> ReadAsync(CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        // Taken before the fault is looked at, so that unplugging in between is not missed.
        var unplugged = Volatile.Read(ref _unplugged).Token;
        if (Fault is { } fault && fault != DeviceResult.Ok)
        {
            return new ScanResult(fault, null);
        }
        using var either = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, unplugged);
        try
        {
            var code = await _scans.Reader.ReadAsync(either.Token).ConfigureAwait(false);
            return new ScanResult(DeviceResult.Ok, code);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return new ScanResult(DeviceResult.NotConnected, null);
        }
    }

    private protected override void OnUnplugged() =>
        Interlocked.Exchange(ref _unplugged, new CancellationTokenSource()).Cancel();
}
