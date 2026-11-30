from django.db import migrations, models


class Migration(migrations.Migration):
    initial = True
    dependencies: list[tuple[str, str]] = []

    operations = [
        migrations.CreateModel(
            name="OutboxEvent",
            fields=[
                ("id", models.CharField(max_length=128, primary_key=True, serialize=False)),
                ("channel", models.CharField(max_length=100)),
                ("event_key", models.CharField(max_length=256, null=True)),
                ("envelope", models.TextField()),
                ("created_at", models.DateTimeField()),
                ("attempts", models.IntegerField(default=0)),
                ("next_attempt_at", models.DateTimeField()),
                ("last_error", models.CharField(max_length=200, null=True)),
                ("published_at", models.DateTimeField(null=True)),
                ("failed_at", models.DateTimeField(null=True)),
            ],
            options={"db_table": "pso_outbox"},
        ),
        migrations.AddIndex(
            model_name="outboxevent",
            index=models.Index(condition=models.Q(("published_at__isnull", True), ("failed_at__isnull", True)), fields=["next_attempt_at"], name="pso_outbox_pending"),
        ),
    ]
