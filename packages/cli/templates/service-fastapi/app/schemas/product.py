import uuid
from datetime import datetime, timezone
from decimal import Decimal
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, PlainSerializer, StringConstraints

Sku = Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=64, pattern=r"^[A-Z0-9][A-Z0-9-]*[A-Z0-9]$")]  # Rust regex (pydantic-core): $ is the end of input
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
# exact decimal in, JSON string out ("12.50"): its exact value survives every client
Money = Annotated[Decimal, Field(ge=Decimal("0.00"), le=Decimal("9999999999.99"), max_digits=12, decimal_places=2), PlainSerializer(lambda d: f"{d:.2f}", return_type=str)]
Utc = Annotated[datetime, PlainSerializer(lambda d: d.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"), return_type=str)]


class ProductRequest(BaseModel):
    """The body of POST /products and PUT /products/{id}."""

    model_config = ConfigDict(extra="forbid")
    sku: Sku
    name: Name
    description: Annotated[str | None, StringConstraints(strip_whitespace=True, max_length=2000)] = None
    price: Money
    active: bool | None = None


class ProductResponse(BaseModel):
    """A product as the API returns it. Internal columns (version) never leave the service."""

    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    sku: str
    name: str
    description: str | None
    price: Money
    active: bool
    created_at: Utc = Field(serialization_alias="createdAt")
    updated_at: Utc = Field(serialization_alias="updatedAt")


class PageResponse(BaseModel):
    """The paginated contract of every list endpoint."""

    items: list[ProductResponse]
    page: int
    size: int
    total_items: int = Field(serialization_alias="totalItems")
    total_pages: int = Field(serialization_alias="totalPages")
