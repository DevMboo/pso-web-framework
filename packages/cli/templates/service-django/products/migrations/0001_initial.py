import uuid

import django.db.models.functions.text
from django.db import migrations, models


class Migration(migrations.Migration):
    """Products. Migrations are append-only: never edit an applied one, add a new one (pso make:migration <name>)."""

    initial = True
    dependencies: list[tuple[str, str]] = []

    operations = [
        migrations.CreateModel(
            name="Product",
            fields=[
                ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ("sku", models.CharField(max_length=64)),
                ("name", models.CharField(max_length=120)),
                ("description", models.TextField(blank=True, max_length=2000, null=True)),
                ("price", models.DecimalField(decimal_places=2, max_digits=12)),
                ("active", models.BooleanField(default=True)),
                ("created_at", models.DateTimeField(auto_now_add=True)),
                ("updated_at", models.DateTimeField(auto_now=True)),
                ("version", models.BigIntegerField(default=0)),
            ],
            options={
                "db_table": "products",
                "indexes": [
                    models.Index(django.db.models.functions.text.Lower("name"), name="ix_products_name"),
                    models.Index(fields=["price"], name="ix_products_price"),
                    models.Index(fields=["created_at", "id"], name="ix_products_created_at"),
                ],
                "constraints": [
                    models.UniqueConstraint(fields=("sku",), name="uk_products_sku"),
                    models.CheckConstraint(condition=models.Q(("price__gte", 0), ("price__lte", 9999999999.99)), name="ck_products_price_range"),
                ],
            },
        ),
    ]
