using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Club.Contracts;

/// <summary>The only serializer options to use with contract types.</summary>
public static class ContractJson
{
    public static JsonSerializerOptions Options { get; } = CreateOptions();

    private static JsonSerializerOptions CreateOptions()
    {
        var options = new JsonSerializerOptions
        {
            // The contract leaves optional fields out; it does not send them as null.
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
            RespectNullableAnnotations = true,
            Converters =
            {
                new UtcTimestampConverter(),
                // Also covers lists of enums.
                new JsonStringEnumConverter(namingPolicy: null, allowIntegerValues: false),
            },
        };
        options.MakeReadOnly(populateMissingResolver: true);
        return options;
    }

    /// <summary>By default .NET writes "+00:00", which the contract refuses, and reads any offset.</summary>
    private sealed class UtcTimestampConverter : JsonConverter<DateTimeOffset>
    {
        public override DateTimeOffset Read(
            ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        {
            if (reader.TokenType == JsonTokenType.String
                && reader.GetString()!.EndsWith('Z')
                && reader.TryGetDateTimeOffset(out var value))
            {
                return value;
            }
            throw new JsonException("Expected an ISO 8601 time in UTC that ends in Z.");
        }

        public override void Write(
            Utf8JsonWriter writer, DateTimeOffset value, JsonSerializerOptions options) =>
            writer.WriteStringValue(
                value.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.FFFFFF'Z'", CultureInfo.InvariantCulture));
    }
}
