namespace Companion.Drivers;

/// <summary>
/// A receipt as the server wrote it. The Companion prints the lines and calculates nothing: no
/// totals, taxes or change.
/// </summary>
public sealed record Receipt(IReadOnlyList<string> Lines);

public interface IReceiptPrinter : IPosDevice
{
    Task<DeviceResult> PrintAsync(Receipt receipt, CancellationToken cancellationToken = default);
}
