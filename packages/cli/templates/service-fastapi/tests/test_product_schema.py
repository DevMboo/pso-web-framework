"""Unit tests (PSO Testing: Arrange, Act, Assert): the request rules of a product, without the HTTP pipeline or a database."""

import pytest
from pydantic import ValidationError

from pso_testing import assert_contains, assert_equals, assert_raises

from app.schemas.product import ProductRequest

VALID = {"sku": "KB-100", "name": "Keyboard", "price": "49.90"}


def test_a_valid_request_is_normalized() -> None:
    request = ProductRequest(**{**VALID, "sku": " KB-100 ", "name": "  Keyboard  "})
    assert_equals({"sku": request.sku, "name": request.name, "price": f"{request.price:.2f}"}, {"sku": "KB-100", "name": "Keyboard", "price": "49.90"})


@pytest.mark.parametrize(("field", "value"), [("sku", "kb 100"), ("name", ""), ("price", "-1"), ("price", "1.234")])
def test_an_invalid_value_is_refused_on_its_field(field: str, value: str) -> None:
    with assert_raises(ValidationError) as caught:
        ProductRequest(**{**VALID, field: value})
    assert_contains([e["loc"][0] for e in caught["error"].errors()], field)


def test_a_field_outside_the_contract_is_refused() -> None:
    with assert_raises(ValidationError) as caught:
        ProductRequest(**VALID, internal=True)
    assert_contains([e["loc"][0] for e in caught["error"].errors()], "internal")
