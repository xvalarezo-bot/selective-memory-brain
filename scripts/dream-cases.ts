// Labelled memory pairs for tuning the dream thresholds. All synthetic.
//
// A dream compares two memories by the meaning of their summaries. `related`
// pairs are two memories a person would be glad to see linked: the same
// subject told from two sides, in different words. `duplicate` pairs say the
// same thing twice. `nearMiss` pairs share a word or a setting but not a
// meaning, and must not be proposed. `alone` memories have no partner. Every
// pair not labelled related or duplicate counts as unrelated, so a threshold
// is also charged for every cross-topic pair it would propose.

export interface DreamCases {
  related: [string, string][];
  duplicate: [string, string][];
  nearMiss: [string, string][];
  alone: string[];
}

export const DREAM_CASES: DreamCases = {
  related: [
    ["Allergic to penicillin; had a rash in 2019", "The doctor said to avoid amoxicillin and other antibiotics in that family"],
    ["Dog is called Biscuit, a beagle who hates thunder", "Bought a calming vest for the dog to wear during storms"],
    ["Prefers aisle seats on long flights", "Gets restless on planes and likes to stand up and walk every hour"],
    ["Mother's birthday is March 14", "Mom loves orchids and keeps them on the kitchen windowsill"],
    ["Working on a warehouse slotting pilot to cut picker travel", "Fast-moving items should sit near the packing stations to shorten walks"],
    ["Training for a half marathon in April", "Long run every Sunday morning, adding a kilometre each week"],
    ["The kitchen sink has been leaking under the cabinet", "Plumber is booked for Tuesday to replace the drain pipe"],
    ["Learning Spanish with a tutor twice a week", "Practises Spanish verb conjugations on the train to work"],
    ["Wants to move the team retrospective to Fridays", "Monday retros keep getting cut short by the weekly planning meeting"],
    ["The car is due for its annual inspection in May", "The car's brake pads were flagged as worn at the last service"],
    ["Daughter starts piano lessons in September", "Looking for a second-hand upright piano for the living room"],
    ["Keeps the house at 19 degrees in winter to save on heating", "The gas bill doubled last January"],
    ["The book club is reading a novel set in Lisbon this month", "Book club meets at the library on the first Thursday"],
    ["Vegetarian since 2020", "Favourite dinner is a chickpea and spinach curry"],
    ["The garden shed roof leaks when it rains hard", "Ordered roofing felt to patch the shed"],
    ["Uses a standing desk in the afternoons for back pain", "The physiotherapist suggested changing posture every half hour"],
  ],
  duplicate: [
    ["Prefers tea over coffee in the morning", "Likes to start the day with tea rather than coffee"],
    ["The office wifi password changes every quarter", "Every three months the office wifi password is changed"],
    ["Sister lives in Toronto", "My sister's home is in Toronto"],
    ["The project deadline moved to the end of June", "The project is now due at the end of June"],
    ["Never schedule meetings before 10am", "Do not book any meetings earlier than 10 in the morning"],
    ["The backup drive is in the top drawer of the desk", "Keeps the backup hard drive in the desk's top drawer"],
    ["Is afraid of heights", "Has a fear of high places"],
    ["Pays the rent on the first of every month", "Rent is paid on the 1st of each month"],
  ],
  nearMiss: [
    ["Apple shares rose after the earnings call", "Baked an apple pie for the neighbours"],
    ["The bank holiday is on Monday", "Walked along the river bank at sunset"],
    ["Python script that renames the invoice files", "Saw a python at the reptile house with the kids"],
    ["The match against the rival club is on Saturday", "Out of matches for the fireplace"],
    ["Booked a table for two at the Italian place", "Needs a new table for the home office"],
    ["The spring cleaning list is on the fridge", "Replaced the broken spring in the garage door"],
    ["Charged the phone fully before the hike", "The shop charged too much for delivery"],
    ["Plays bass in a weekend band", "Caught a sea bass on the fishing trip"],
  ],
  alone: [
    "Favourite colour is dark green",
    "The house was built in 1962",
    "Has a library card for the central branch",
    "Wears size 43 shoes",
    "The weekly team meeting is on Wednesday at 3pm",
    "Uses a password manager for every account",
    "Grew up near the coast",
    "Takes the 7:40 train most weekdays",
    "The router is in the hallway cupboard",
    "Plans a trip to Japan next autumn",
  ],
};
