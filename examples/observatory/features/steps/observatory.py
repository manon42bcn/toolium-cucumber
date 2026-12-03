"""Steps for the fictional observatory used in the extension screenshots."""

from behave import step


@step('telescope "{name}" is available')
def available_telescope(context, name):
    """Select a telescope that is free for the next observing session."""
    context.telescope = name
    context.storm = False


@step('a storm is approaching')
def approaching_storm(context):
    """Close the telescope dome for unsafe weather."""
    context.storm = True


@step('an observer requests a reservation')
def request_reservation(context):
    """Accept reservations only when the dome can open."""
    context.reserved = not context.storm


@step('the reservation is confirmed')
def confirmed_reservation(context):
    """Check that the requested telescope was reserved."""
    assert context.reserved, f"Could not reserve {context.telescope}: the dome is closed during a storm."


@step('the observatory is open')
def open_observatory(context):
    """Set the public status shown to visitors."""
    context.banner = "Welcome to the observatory."


@step('the banner reads "{text}"')
def check_banner(context, text):
    """Check the localized welcome text used in the resource preview."""
    reference = "[LANG:observatory.banner::en]"
    expected = "Welcome to the observatory." if text == reference else text
    assert context.banner == expected
