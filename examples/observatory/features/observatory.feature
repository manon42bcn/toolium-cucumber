Feature: Observatory reservations
  The observatory reserves telescope time when the sky is suitable.

  @smoke @jira.ORBIT-12
  Scenario Outline: Reserve a telescope
    Given telescope "<telescope>" is available
    When an observer requests a reservation
    Then the reservation is confirmed

    Examples:
      | telescope |
      | Luna      |
      | Vega      |

  Scenario: Show the observatory banner
    Given the observatory is open
    Then the banner reads "[LANG:observatory.banner::en]"

  @demo_failure
  Scenario: Reserve during a storm
    Given telescope "Vega" is available
    And a storm is approaching
    When an observer requests a reservation
    Then the reservation is confirmed
