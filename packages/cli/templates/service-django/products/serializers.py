from decimal import Decimal

from rest_framework import serializers

from products.models import Product


class ProductSerializer(serializers.ModelSerializer):
    """The API shape of a product. The price is a JSON string ("12.50"); internal columns (version) never leave the service."""

    sku = serializers.RegexField(r"^[A-Z0-9][A-Z0-9-]*[A-Z0-9]\Z", min_length=3, max_length=64, trim_whitespace=True,
                                 error_messages={"invalid": "must contain only upper-case letters, digits and inner hyphens (for example KB-100)"})
    name = serializers.CharField(min_length=1, max_length=120, trim_whitespace=True)
    description = serializers.CharField(max_length=2000, required=False, allow_null=True, trim_whitespace=True)
    price = serializers.DecimalField(max_digits=12, decimal_places=2, min_value=Decimal("0.00"), max_value=Decimal("9999999999.99"), coerce_to_string=True)
    active = serializers.BooleanField(required=False, default=True)
    createdAt = serializers.DateTimeField(source="created_at", read_only=True)
    updatedAt = serializers.DateTimeField(source="updated_at", read_only=True)

    class Meta:
        model = Product
        fields = ["id", "sku", "name", "description", "price", "active", "createdAt", "updatedAt"]
        read_only_fields = ["id"]
        validators: list[object] = []  # uniqueness is the database's (a violation answers 409, never a race-prone pre-check)

    def to_internal_value(self, data):  # type: ignore[no-untyped-def]
        unknown = set(data) - set(self.fields) if isinstance(data, dict) else set()
        if unknown:
            raise serializers.ValidationError({k: ["is not allowed"] for k in sorted(unknown)})
        return super().to_internal_value(data)
