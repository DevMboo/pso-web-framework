"""The declarative base of the service's models; the engine and sessions come from PSO (pso_fastapi.session)."""

from sqlalchemy.orm import DeclarativeBase


class Base(DeclarativeBase):
    pass
