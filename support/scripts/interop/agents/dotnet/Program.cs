// PSO Dispatch interoperability agent (.NET, Pso.AspNetCore): the line protocol of support/scripts/interop/agents/python_agent.py, on the public
// hosting API a generated service uses (AddPso, AddHandler, the Dispatch hosted service).
using System.Text.Json;
using System.Text.Json.Nodes;
using Pso;
using Pso.Dispatch;
using Pso.Dispatch.Kafka;
using Pso.Dispatch.RabbitMQ;
using Pso.Dispatch.Redis;
using Pso.Json;

var e = Environment.GetEnvironmentVariables().Cast<System.Collections.DictionaryEntry>().ToDictionary(x => (string)x.Key, x => (string?)x.Value ?? "");
string Get(string k) => e.TryGetValue(k, out var v) ? v : "";
var env = new Dictionary<string, string>(e)
{
    ["PSO_SERVICE_NAME"] = Get("CL_SOURCE"), ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = Get("CL_PROVIDER"), ["PSO_DISPATCH_TRUST_MODE"] = Get("CL_TRUST_MODE") is "" ? "off" : Get("CL_TRUST_MODE"),
    ["PSO_DISPATCH_REDIS_URL"] = Get("PSO_TEST_REDIS_URL"), ["PSO_DISPATCH_RABBITMQ_URL"] = Get("PSO_TEST_RABBITMQ_URL"), ["PSO_DISPATCH_KAFKA_BROKERS"] = Get("PSO_TEST_KAFKA_BROKERS"),
    ["PSO_DISPATCH_IDEMPOTENCY_STORE"] = "memory", ["PSO_DISPATCH_RETRY_INITIAL_DELAY_MS"] = "20", ["PSO_LOG_FORMAT"] = "text", ["PSO_LOG_LEVEL"] = "error", ["PORT"] = "39111",
};
var builder = WebApplication.CreateBuilder();
builder.Logging.SetMinimumLevel(LogLevel.Error);
var pso = builder.AddPso(PsoSettings.FromEnvironment(env));
pso.EventsDirectory = Get("CL_EVENTS_DIR") is "" ? Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "..", "dispatch") : Get("CL_EVENTS_DIR");
pso.AddRedisDispatch().AddRabbitMqDispatch().AddKafkaDispatch();
var consume = Get("CL_MODE") == "consume";
if (consume)
{
    pso.AddHandler<Printer, JsonNode>("it.user-created", Get("CL_GROUP"));
    pso.AddHandler<Printer, JsonNode>("it.order-placed", Get("CL_GROUP"));
}
var app = builder.Build();
await app.StartAsync();
if (consume)
{
    Console.WriteLine("READY");
    await Console.In.ReadToEndAsync(); // until stdin closes
}
else
{
    try
    {
        var r = await app.Services.GetRequiredService<IPsoDispatch>().PublishAsync(Get("CL_TYPE"), JsonNode.Parse(Get("CL_PAYLOAD"))!, new PublishOptions(CorrelationId: Get("CL_CORRELATION"), Id: Get("CL_ID")));
        Console.WriteLine($"PUBLISHED {r.Provider}");
    }
    catch (DispatchException ex) { Console.WriteLine($"ERROR {ex.Code} {ex.Message}"); }
}
await app.StopAsync();

internal sealed class Printer : IDispatchHandler<JsonNode>
{
    public Task HandleAsync(JsonNode payload, ConsumeContext ctx, CancellationToken ct)
    {
        var env = ctx.Envelope;
        var o = new JsonObject
        {
            ["type"] = env.Type, ["id"] = env.Id, ["source"] = env.Source, ["correlationId"] = env.CorrelationId, ["version"] = env.Version, ["verifiedSource"] = ctx.VerifiedSource,
            ["payload"] = payload.DeepClone(), ["canonical"] = Canonical.Serialize(payload, sortKeys: true),
        };
        Console.WriteLine("RECEIVED " + o.ToJsonString(new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }));
        return Task.CompletedTask;
    }
}
