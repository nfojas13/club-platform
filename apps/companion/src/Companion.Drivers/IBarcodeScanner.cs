namespace Companion.Drivers;

/// <param name="Result">Whether a code was read.</param>
/// <param name="Code">The code, only when <paramref name="Result"/> is <see cref="DeviceResult.Ok"/>.</param>
public sealed record ScanResult(DeviceResult Result, string? Code)
{
    /// <summary>Leaves the code out, so that it does not reach a log by accident.</summary>
    public override string ToString() => $"ScanResult {{ Result = {Result} }}";
}

/// <summary>
/// A scan made while nobody is reading is dropped, so that an old code cannot be added to a later sale.
/// </summary>
public interface IBarcodeScanner : IPosDevice
{
    /// <summary>
    /// Waits for the next scan. Cancelling stops the wait. Unplugging the scanner ends the wait with
    /// <see cref="DeviceResult.NotConnected"/>.
    /// </summary>
    Task<ScanResult> ReadAsync(CancellationToken cancellationToken = default);
}
