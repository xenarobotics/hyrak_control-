"""devices: linked handhelds and desktop apps (docs/redesign/SYNC.md)

One row per linked device, scoped to a workspace, holding only the SHA-256
of the device's key. Revoking sets revoked_at; rows are kept for the record.

Downgrade drops the table.

Revision ID: b9d4e2f7a1c3
Revises: a7c3e9f1b2d4
Create Date: 2026-12-13
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "b9d4e2f7a1c3"
down_revision: Union[str, Sequence[str], None] = "a7c3e9f1b2d4"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "devices",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("workspace_id", sa.String(length=36),
                  sa.ForeignKey("workspaces.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("kind", sa.String(length=16), nullable=False),
        sa.Column("prefix", sa.String(length=12), nullable=False),
        sa.Column("key_hash", sa.String(length=64), nullable=False),
        sa.Column("created_by", sa.String(length=36), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.text("now()")),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_devices_workspace_id", "devices", ["workspace_id"])
    op.create_index("ix_devices_key_hash", "devices", ["key_hash"], unique=True)


def downgrade() -> None:
    op.drop_index("ix_devices_key_hash", table_name="devices")
    op.drop_index("ix_devices_workspace_id", table_name="devices")
    op.drop_table("devices")
