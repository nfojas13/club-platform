using System.Reflection;
using Companion.Drivers;
using Companion.Drivers.Fakes;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Companion.Tests.Acceptance;

/// <summary>P1-31 criterion 2: printer, drawer, scanner and terminal interfaces with fake versions.</summary>
public class DeviceFakeTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static TerminalCharge Charge(string reference, long amount = 12_345, string currency = "PHP") =>
        new(reference, new Money(amount, currency));

    [Fact]
    public async Task The_running_companion_provides_all_four_devices_as_marked_fakes()
    {
        await using var app = await Support.StartApp();

        IPosDevice[] devices =
        [
            app.Services.GetRequiredService<IReceiptPrinter>(),
            app.Services.GetRequiredService<ICashDrawer>(),
            app.Services.GetRequiredService<IBarcodeScanner>(),
            app.Services.GetRequiredService<IPaymentTerminal>(),
        ];

        foreach (var device in devices)
        {
            Assert.True(device.IsSimulated);
            Assert.Equal(DeviceState.Ready, await device.GetStateAsync(Token));
        }
    }

    [Fact]
    public async Task A_request_cancelled_before_it_starts_does_nothing_on_any_device()
    {
        var printer = new FakeReceiptPrinter();
        var drawer = new FakeCashDrawer();
        var scanner = new FakeBarcodeScanner();
        var terminal = new FakePaymentTerminal();
        scanner.Scan("kept");
        var cancelled = new CancellationToken(canceled: true);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => printer.PrintAsync(new Receipt(["x"]), cancelled));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => drawer.OpenAsync(cancelled));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => scanner.ReadAsync(cancelled));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => terminal.ChargeAsync(Charge("a"), cancelled));

        Assert.Empty(printer.Printed);
        Assert.Equal(0, drawer.TimesOpened);
        Assert.Equal(0, terminal.ChargesSent);
        Assert.Equal("kept", (await scanner.ReadAsync(Token)).Code);
    }

    [Fact]
    public async Task The_printer_keeps_the_lines_as_given_including_peso_and_filipino_text()
    {
        var printer = new FakeReceiptPrinter();
        string[] lines = ["Kabuuan ₱1,234.50", "Salamat po, Niño", ""];

        await printer.PrintAsync(new Receipt(lines), Token);

        Assert.Equal(lines, Assert.Single(printer.Printed).Lines);
    }

    [Fact]
    public async Task Scans_are_read_once_each_and_in_order()
    {
        var scanner = new FakeBarcodeScanner();
        var first = scanner.ReadAsync(Token);
        scanner.Scan("one");
        scanner.Scan("two");

        Assert.Equal("one", (await first).Code);
        Assert.Equal("two", (await scanner.ReadAsync(Token)).Code);
        using var limit = new CancellationTokenSource();
        var third = scanner.ReadAsync(limit.Token);
        Assert.False(third.IsCompleted);
        await limit.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => third);
    }

    [Fact]
    public async Task A_double_submit_while_the_customer_is_at_the_terminal_sends_one_charge()
    {
        var customer = new TaskCompletionSource();
        var terminal = new FakePaymentTerminal { Hold = customer.Task };

        var first = terminal.ChargeAsync(Charge("sale-9"), Token);
        var again = await Task.WhenAll(
            Enumerable.Range(0, 50).Select(_ => Task.Run(() => terminal.ChargeAsync(Charge("sale-9"), Token), Token)));

        Assert.All(again, outcome => Assert.Equal(TerminalOutcome.Unknown, outcome));
        Assert.Equal(1, terminal.ChargesSent);
        customer.SetResult();
        Assert.Equal(TerminalOutcome.Approved, await first);
        Assert.Equal(TerminalOutcome.Approved, await terminal.ChargeAsync(Charge("sale-9"), Token));
        Assert.Equal(1, terminal.ChargesSent);
    }

    [Fact]
    public async Task Concurrent_charges_on_many_references_send_one_per_reference()
    {
        var terminal = new FakePaymentTerminal();
        using var start = new ManualResetEventSlim();
        var calls = Enumerable.Range(0, 400).Select(i => Task.Run(
            () =>
            {
                start.Wait(Token);
                return terminal.ChargeAsync(Charge($"sale-{i % 20}"), Token);
            },
            Token)).ToList();

        start.Set();
        var outcomes = await Task.WhenAll(calls);

        Assert.All(outcomes, outcome => Assert.Equal(TerminalOutcome.Approved, outcome));
        Assert.Equal(20, terminal.ChargesSent);
    }

    [Theory]
    [InlineData(99_999, "PHP")]
    [InlineData(12_345, "USD")]
    public async Task A_reference_reused_for_a_different_amount_or_currency_is_refused_and_nothing_is_sent(long amount, string currency)
    {
        var terminal = new FakePaymentTerminal();
        await terminal.ChargeAsync(Charge("sale-1"), Token);

        await Assert.ThrowsAsync<InvalidOperationException>(() => terminal.ChargeAsync(Charge("sale-1", amount, currency), Token));

        Assert.Equal(1, terminal.ChargesSent);
        Assert.Equal(TerminalOutcome.Approved, await terminal.QueryAsync("sale-1", Token));
    }

    [Fact]
    public async Task A_charge_that_never_left_can_be_retried_with_the_same_reference_and_is_sent_once()
    {
        var terminal = new FakePaymentTerminal { Fault = DeviceResult.NotConnected };
        Assert.Equal(TerminalOutcome.NotSent, await terminal.ChargeAsync(Charge("sale-2"), Token));
        terminal.Fault = null;

        Assert.Equal(TerminalOutcome.Approved, await terminal.ChargeAsync(Charge("sale-2"), Token));
        Assert.Equal(TerminalOutcome.Approved, await terminal.ChargeAsync(Charge("sale-2"), Token));

        Assert.Equal(1, terminal.ChargesSent);
    }

    [Fact]
    public async Task Querying_never_charges_and_an_unreachable_terminal_answers_unknown_not_a_guess()
    {
        var terminal = new FakePaymentTerminal();
        Assert.Equal(TerminalOutcome.NotFound, await terminal.QueryAsync("sale-3", Token));
        Assert.Equal(0, terminal.ChargesSent);
        await terminal.ChargeAsync(Charge("sale-3"), Token);
        terminal.Fault = DeviceResult.NotConnected;

        Assert.Equal(TerminalOutcome.Unknown, await terminal.QueryAsync("sale-3", Token));
        Assert.Equal(TerminalOutcome.Unknown, await terminal.QueryAsync("never-sent", Token));
    }

    /// <summary>Property: no order of charges, retries, queries and faults sends a reference twice.</summary>
    [Fact]
    public async Task Property_any_sequence_of_calls_sends_at_most_one_charge_per_reference()
    {
        DeviceResult?[] faults = [null, null, DeviceResult.NotConnected, DeviceResult.Failed, DeviceResult.Unknown];
        TerminalOutcome[] outcomes = [TerminalOutcome.Approved, TerminalOutcome.Declined, TerminalOutcome.Cancelled];
        for (var seed = 0; seed < 500; seed++)
        {
            var random = new Random(seed);
            var terminal = new FakePaymentTerminal();
            var sent = new Dictionary<string, TerminalOutcome>();
            for (var step = 0; step < 40; step++)
            {
                terminal.Fault = faults[random.Next(faults.Length)];
                terminal.NextOutcome = outcomes[random.Next(outcomes.Length)];
                var reference = $"sale-{random.Next(4)}";
                var where = $"seed {seed}, step {step}";
                if (random.Next(2) == 0)
                {
                    var outcome = await terminal.ChargeAsync(Charge(reference), Token);
                    if (sent.TryGetValue(reference, out var earlier))
                    {
                        Assert.True(earlier == outcome, where);
                    }
                    else if (terminal.Fault == DeviceResult.NotConnected)
                    {
                        Assert.True(outcome == TerminalOutcome.NotSent, where);
                    }
                    else
                    {
                        Assert.True(outcome == (terminal.Fault is null ? terminal.NextOutcome : TerminalOutcome.Unknown), where);
                        sent[reference] = outcome;
                    }
                }
                else
                {
                    var outcome = await terminal.QueryAsync(reference, Token);
                    var expected = terminal.Fault is not null ? TerminalOutcome.Unknown
                        : sent.TryGetValue(reference, out var known) ? known : TerminalOutcome.NotFound;
                    Assert.True(expected == outcome, where);
                }
                Assert.True(sent.Count == terminal.ChargesSent, where);
            }
        }
    }

    [Theory]
    [InlineData("sale 1")]
    [InlineData("sale/1")]
    [InlineData("sále")]
    [InlineData("１２３")]
    [InlineData("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")]
    public async Task An_unusable_reference_is_refused_for_charges_and_queries(string reference)
    {
        Assert.ThrowsAny<ArgumentException>(() => Charge(reference));
        await Assert.ThrowsAnyAsync<ArgumentException>(() => new FakePaymentTerminal().QueryAsync(reference, Token));
    }

    [Fact]
    public void A_reference_of_64_characters_and_the_largest_amount_are_accepted()
    {
        var charge = Charge(new string('a', 64), long.MaxValue);

        Assert.Equal(long.MaxValue, charge.Amount.MinorUnits);
    }

    [Fact]
    public void Money_is_integer_minor_units_and_no_driver_type_holds_a_fraction()
    {
        Assert.Equal(typeof(long), typeof(Money).GetProperty(nameof(Money.MinorUnits))!.PropertyType);
        Type[] fractions = [typeof(float), typeof(double), typeof(decimal)];

        Assert.DoesNotContain(DriverMembers(), member => fractions.Contains(member.Type));
    }

    [Fact]
    public void No_driver_type_has_a_field_for_card_data()
    {
        Assert.DoesNotContain(
            DriverMembers(),
            member => System.Text.RegularExpressions.Regex.IsMatch(
                member.Name, "^(Pan|Pin)$|CardNumber|CardHolder|Cvv|Cvc|Expiry|Expiration|TrackData|AccountNumber",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase));
        Assert.Equal(
            ["Amount", "Reference"],
            typeof(TerminalCharge).GetProperties().Select(property => property.Name).Order(StringComparer.Ordinal));
    }

    private static IEnumerable<(string Name, Type Type)> DriverMembers() =>
        typeof(IPosDevice).Assembly.GetExportedTypes()
            .SelectMany(type => type.GetProperties(BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static))
            .Select(property => (property.Name, Nullable.GetUnderlyingType(property.PropertyType) ?? property.PropertyType));
}
