// Labelled cases for tuning the meaning threshold of cue recall.
//
// Each memory has its cues (what the owner or app attached) and its summary,
// which is also matched as a cue. `fires` are messages that should wake it:
// paraphrases and associations, the way a smell or a song brings a memory back.
// `quiet` are messages that should not: other topics, and near misses that share
// a word but not the meaning. Exact cue phrases are left out, because those
// match by text whatever the threshold.

export interface RecallCase { summary: string; cues: string[]; fires: string[]; quiet: string[] }

export const RECALL_CASES: RecallCase[] = [
  {
    summary: "Allergic to penicillin; had a rash in 2019",
    cues: ["penicillin allergy", "antibiotics"],
    fires: ["the doctor wants to prescribe me amoxicillin", "can I take this antibiotic for my ear infection?", "what medicines should I avoid?"],
    quiet: ["what time is the pharmacy open on Sunday", "help me plan a birthday party", "I need new running shoes"],
  },
  {
    summary: "Dog is called Biscuit, a beagle who hates thunder",
    cues: ["my dog", "Biscuit"],
    fires: ["there's a storm tonight, how do I keep my pup calm?", "taking the beagle to the vet tomorrow", "what treats are safe for puppies"],
    quiet: ["what's the weather in Lisbon", "fix this SQL query", "recipe for banana bread"],
  },
  {
    summary: "Prefers aisle seats and never books flights before 10am",
    cues: ["flight booking", "seat preference"],
    fires: ["find me a plane ticket to Denver next week", "book the cheapest morning flight to Chicago", "which seat should I pick on the plane?"],
    quiet: ["what's a good book to read", "my train is late", "summarize this contract"],
  },
  {
    summary: "Mother's birthday is March 14; she loves orchids",
    cues: ["mom's birthday", "gift for mom"],
    fires: ["what should I get my mother this year", "remind me what flowers my mum likes", "plans for my mom's special day in March"],
    quiet: ["when is the tax deadline", "suggest a laptop for coding", "how do orchids photosynthesize? it's for my biology homework"],
  },
  {
    summary: "Working on a warehouse slotting pilot to cut picker travel",
    cues: ["slotting pilot", "warehouse layout"],
    fires: ["how do I reduce walking time for order pickers", "where should fast-moving items go on the shelves", "draft the pilot proposal for the distribution center"],
    quiet: ["how do I write a cover letter", "best pizza near me", "explain how a car engine works"],
  },
  {
    summary: "Grandmother made cinnamon rolls every Christmas morning",
    cues: ["cinnamon", "grandma's kitchen"],
    fires: ["the smell of fresh cinnamon buns takes me back", "what should we bake for Christmas breakfast", "my grandma's recipes"],
    quiet: ["how do I reset my router", "write a haiku about the ocean", "convert 30 miles to kilometers"],
  },
  {
    summary: "Song 'Clair de Lune' played at our wedding",
    cues: ["wedding song", "Clair de Lune"],
    fires: ["Debussy came on the radio and I teared up", "what music did we have at the wedding?", "plan something for our anniversary"],
    quiet: ["how do I fix a flat tire", "explain compound interest", "what's the capital of Peru"],
  },
  {
    summary: "Never deploy on Fridays; production changes go out Tuesday to Thursday",
    cues: ["deploy schedule", "release day"],
    fires: ["can we ship the release this Friday afternoon?", "when should I push this to production", "planning the rollout for the new version"],
    quiet: ["what day is the farmers market", "translate hello into Japanese", "find a dentist nearby"],
  },
  {
    summary: "Training for a half marathon in April, running 4 days a week",
    cues: ["half marathon", "running plan"],
    fires: ["how many miles should my long run be this weekend", "my knees hurt after jogging", "race day nutrition tips"],
    quiet: ["the marathon of meetings today was exhausting, summarize my notes", "what's on Netflix", "how do I make a budget spreadsheet"],
  },
  {
    summary: "Landlord is Mr. Okafor; rent is due on the 1st",
    cues: ["landlord", "rent"],
    fires: ["my apartment heater is broken, who do I call", "when do I need to pay for the flat this month", "write to the property owner about the leak"],
    quiet: ["rent a car in Miami", "who painted the Mona Lisa", "write a poem about autumn"],
  },
];
