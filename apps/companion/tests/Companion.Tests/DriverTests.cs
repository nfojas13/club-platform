using Companion.Drivers;
using Companion.Drivers.Fakes;
using Xunit;

namespace Companion.Tests;

public class DriverTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static TerminalCharge Charge(string reference = "sale-1", long amount = 5000) =>
        new(reference, new Money(amount, "PHP"));

    [Fact]
    public async Task Printer_and_drawer_work_and_fail_on_demand()
    {
        var printer = new FakeReceiptPrinter();
        var drawer = new FakeCashDrawer();

        Assert.Equal(DeviceResult.Ok, await printer.PrintAsync(new Receipt(["Total"]), Token));
        Assert.Equal(DeviceResult.Ok, await drawer.OpenAsync(Token));

        printer.Fault = DeviceResult.Failed;
        drawer.Fault = DeviceResult.NotConnected;

        Assert.Equal(DeviceResult.Failed, await printer.PrintAsync(new Receipt(["Total"]), Token));
        Assert.Equal(DeviceResult.NotConnected, await drawer.OpenAsync(Token));
        Assert.Equal(DeviceState.NeedsAttention, await printer.GetStateAsync(Token));
        Assert.Equal(DeviceState.NotConnected, await drawer.GetStateAsync(Token));
        Assert.Single(printer.Printed);
        Assert.Equal(1, drawer.TimesOpened);
    }

    [Fact]
    public async Task Scanner_waits_for_a_scan_and_the_wait_can_be_cancelled()
    {
        var scanner = new FakeBarcodeScanner();
        using var cancel = new CancellationTokenSource();
        var waiting = scanner.ReadAsync(cancel.Token);
        await cancel.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiting);

        scanner.Scan("4800000000017");
        var scan = await scanner.ReadAsync(Token);

        Assert.Equal("4800000000017", scan.Code);
        Assert.DoesNotContain("4800000000017", scan.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_retry_with_the_same_reference_does_not_charge_again()
    {
        var terminal = new FakePaymentTerminal();

        Assert.Equal(TerminalOutcome.Approved, await terminal.ChargeAsync(Charge(), Token));
        terminal.NextOutcome = TerminalOutcome.Declined;
        Assert.Equal(TerminalOutcome.Approved, await terminal.ChargeAsync(Charge(), Token));

        Assert.Equal(1, terminal.ChargesSent);
        await Assert.ThrowsAsync<InvalidOperationException>(() => terminal.ChargeAsync(Charge(amount: 6000), Token));
    }

    [Fact]
    public async Task A_timeout_is_unknown_and_stays_so_until_the_terminal_says_otherwise()
    {
        var terminal = new FakePaymentTerminal { Fault = DeviceResult.Unknown };

        Assert.Equal(TerminalOutcome.Unknown, await terminal.ChargeAsync(Charge(), Token));
        terminal.Fault = DeviceResult.NotConnected;
        Assert.Equal(TerminalOutcome.Unknown, await terminal.ChargeAsync(Charge(), Token));
        terminal.Fault = null;
        terminal.Settle("sale-1", TerminalOutcome.Approved);

        Assert.Equal(TerminalOutcome.Approved, await terminal.QueryAsync("sale-1", Token));
        Assert.Equal(1, terminal.ChargesSent);
    }

    [Fact]
    public async Task Cancelling_after_the_charge_is_sent_gives_unknown()
    {
        var terminal = new FakePaymentTerminal { Hold = new TaskCompletionSource().Task };
        using var cancel = new CancellationTokenSource();
        var charging = terminal.ChargeAsync(Charge(), cancel.Token);
        await cancel.CancelAsync();

        Assert.Equal(TerminalOutcome.Unknown, await charging);
        Assert.Equal(TerminalOutcome.Unknown, await terminal.QueryAsync("sale-1", Token));
    }

    [Fact]
    public async Task An_unplugged_terminal_sends_nothing_and_an_unknown_reference_is_not_found()
    {
        var terminal = new FakePaymentTerminal { Fault = DeviceResult.NotConnected };

        Assert.Equal(TerminalOutcome.NotSent, await terminal.ChargeAsync(Charge(), Token));
        Assert.Equal(0, terminal.ChargesSent);
        terminal.Fault = null;
        Assert.Equal(TerminalOutcome.NotFound, await terminal.QueryAsync("sale-1", Token));
    }

    [Fact]
    public void A_value_nobody_set_is_never_success_or_ready()
    {
        Assert.Equal(DeviceResult.Unknown, default(DeviceResult));
        Assert.Equal(DeviceState.NotConnected, default(DeviceState));
        Assert.Equal(TerminalOutcome.Unknown, default(TerminalOutcome));
    }

    [Fact]
    public async Task A_failure_after_the_charge_is_sent_gives_unknown_and_does_not_throw()
    {
        var terminal = new FakePaymentTerminal { Hold = Task.FromException(new IOException("The cable came out.")) };

        Assert.Equal(TerminalOutcome.Unknown, await terminal.ChargeAsync(Charge(), Token));
        Assert.Equal(TerminalOutcome.Unknown, await terminal.ChargeAsync(Charge(), Token));
        Assert.Equal(1, terminal.ChargesSent);
    }

    [Fact]
    public async Task Not_sent_is_not_counted_and_a_retry_sends()
    {
        var terminal = new FakePaymentTerminal { NextOutcome = TerminalOutcome.NotSent };

        Assert.Equal(TerminalOutcome.NotSent, await terminal.ChargeAsync(Charge(), Token));
        Assert.Equal(0, terminal.ChargesSent);
        terminal.NextOutcome = TerminalOutcome.Approved;
        Assert.Equal(TerminalOutcome.Approved, await terminal.ChargeAsync(Charge(), Token));
        Assert.Equal(1, terminal.ChargesSent);
    }

    [Fact]
    public async Task Unplugging_the_scanner_ends_a_wait()
    {
        var scanner = new FakeBarcodeScanner();
        var waiting = scanner.ReadAsync(Token);

        scanner.Fault = DeviceResult.NotConnected;

        Assert.Equal(DeviceResult.NotConnected, (await waiting).Result);
        scanner.Fault = null;
        scanner.Scan("after");
        Assert.Equal("after", (await scanner.ReadAsync(Token)).Code);
    }

    [Theory]
    [InlineData("", 100, "PHP")]
    [InlineData("has space", 100, "PHP")]
    [InlineData("sale-1\n", 100, "PHP")]
    [InlineData("sale-1", 0, "PHP")]
    [InlineData("sale-1", -1, "PHP")]
    [InlineData("sale-1", 100, "php")]
    public void Bad_charges_are_refused(string reference, long amount, string currency) =>
        Assert.ThrowsAny<ArgumentException>(() => new TerminalCharge(reference, new Money(amount, currency)));
}
