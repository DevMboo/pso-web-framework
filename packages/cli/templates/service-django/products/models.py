import uuid

from django.db import models
from django.db.models.functions import Lower


class Product(models.Model):
    """A product of the catalog (the reference CRUD of every new PSO service). Money is an exact decimal, timestamps are UTC."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    sku = models.CharField(max_length=64)
    name = models.CharField(max_length=120)
    description = models.TextField(max_length=2000, null=True, blank=True)
    price = models.DecimalField(max_digits=12, decimal_places=2)
    active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    # optimistic concurrency: an update applies only to the version it read (see ProductService.update)
    version = models.BigIntegerField(default=0)

    class Meta:
        db_table = "products"
        constraints = [
            models.UniqueConstraint(fields=["sku"], name="uk_products_sku"),
            models.CheckConstraint(condition=models.Q(price__gte=0) & models.Q(price__lte=9999999999.99), name="ck_products_price_range"),
        ]
        indexes = [
            models.Index(Lower("name"), name="ix_products_name"),
            models.Index(fields=["price"], name="ix_products_price"),
            models.Index(fields=["created_at", "id"], name="ix_products_created_at"),
        ]

    def __str__(self) -> str:
        return self.sku
