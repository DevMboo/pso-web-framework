import uuid
from datetime import datetime
from decimal import Decimal

from sqlalchemy import DateTime, Index, Numeric, String, Text, Uuid
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


class Product(Base):
    """A product of the catalog (the reference CRUD of every new PSO service). Money is an exact NUMERIC, timestamps are UTC."""

    __tablename__ = "products"
    # the CHECK constraints and the lower(name) index are PostgreSQL DDL: they live in the migration (migrations/versions), not here
    __table_args__ = (Index("ix_products_created_at", "created_at", "id"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    sku: Mapped[str] = mapped_column(String(64), unique=True)
    name: Mapped[str] = mapped_column(String(120))
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    price: Mapped[Decimal] = mapped_column(Numeric(12, 2))
    active: Mapped[bool] = mapped_column(default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    # optimistic concurrency: a concurrent change answers 409 instead of being lost
    version: Mapped[int] = mapped_column(default=0)

    __mapper_args__ = {"version_id_col": version}
