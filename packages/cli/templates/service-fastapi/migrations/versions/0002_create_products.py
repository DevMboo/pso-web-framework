"""create products

Revision ID: 0002
Revises: 0001
Create Date: 2026-01-01
"""

import sqlalchemy as sa
from alembic import op

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # migrations are append-only: never edit an applied revision, add a new one (pso make:migration <name>)
    op.create_table(
        "products",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("sku", sa.String(64), nullable=False),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("price", sa.Numeric(12, 2), nullable=False),
        sa.Column("active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("version", sa.BigInteger(), nullable=False, server_default="0"),
        sa.UniqueConstraint("sku", name="uk_products_sku"),
        sa.CheckConstraint("char_length(sku) >= 3", name="ck_products_sku_length"),
        sa.CheckConstraint("price >= 0.00 AND price <= 9999999999.99", name="ck_products_price_range"),
    )
    op.create_index("ix_products_name", "products", [sa.text("lower(name)")])
    op.create_index("ix_products_price", "products", ["price"])
    op.create_index("ix_products_created_at", "products", ["created_at", "id"])


def downgrade() -> None:
    op.drop_table("products")
