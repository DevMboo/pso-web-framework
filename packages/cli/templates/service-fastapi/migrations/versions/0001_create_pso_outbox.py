"""create the PSO outbox

Revision ID: 0001
Revises:
Create Date: 2026-01-01
"""

from alembic import op

from pso.outbox import TABLE_SQL

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    # migrations are append-only: never edit an applied revision, add a new one (pso make:migration <name>)
    for statement in TABLE_SQL.split(";"):
        if statement.strip():
            op.execute(statement)


def downgrade() -> None:
    op.drop_table("pso_outbox")
